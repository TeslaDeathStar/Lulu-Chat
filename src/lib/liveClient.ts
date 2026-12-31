import type { ShieldTier, ToolOutputChunkEvent, ToolTimelineItem } from '../shared/types';

export type LiveConnectionState = 'idle' | 'connecting' | 'connected' | 'failed';

export interface LiveClientCallbacks {
  onStateChange: (state: LiveConnectionState, info?: { model?: string; voiceName?: string; endpoint?: string }) => void;
  onInputTranscript: (text: string) => void;
  onOutputTranscript: (text: string) => void;
  onTurnComplete: () => void;
  onToolCall: (item: ToolTimelineItem) => void;
  onToolOutputChunk?: (ev: ToolOutputChunkEvent) => void;
  onToolResult: (item: ToolTimelineItem) => void;
  onError: (err: { status?: number; code?: string; message: string }) => void;
}

function float32ToPcm16Base64(float32: Float32Array): string {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function pcm16Base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const samples = Math.floor(bytes.byteLength / 2);
  const float32 = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    float32[i] = view.getInt16(i * 2, true) / 32768;
  }
  return float32;
}

export class LuluLiveClient {
  private ws: WebSocket | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private activeSources: AudioBufferSourceNode[] = [];
  private nextStartTime = 0;
  private micMuted = false;
  private hasErrored = false;

  constructor(private callbacks: LiveClientCallbacks) {}

  async connect(opts: {
    profileId: string;
    ownerId?:string;
    shieldTier: ShieldTier;
    webSearch: boolean;
    enableMic?: boolean;
  }): Promise<void> {
    this.disconnect(false);
    this.hasErrored = false;
    this.callbacks.onStateChange('connecting');

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams({
      profileId: opts.profileId,
      ...(opts.ownerId?{ownerId:opts.ownerId}:{}),
      shieldTier: opts.shieldTier,
      webSearch: opts.webSearch ? '1' : '0',
    });
    const url = `${protocol}//${window.location.host}/ws/live?${params.toString()}`;

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onmessage = async (event) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'connected') {
        this.callbacks.onStateChange('connected', {
          model: typeof msg.model === 'string' ? msg.model : undefined,
          voiceName: typeof msg.voiceName === 'string' ? msg.voiceName : undefined,
          endpoint: typeof msg.endpoint === 'string' ? msg.endpoint : undefined,
        });
        if (opts.enableMic !== false) {
          await this.startMicrophone();
        }
      } else if (msg.type === 'audio' && typeof msg.data === 'string') {
        this.enqueueAudioChunk(msg.data);
      } else if (msg.type === 'interrupted') {
        this.clearAudioQueue();
      } else if (msg.type === 'input_transcript' && typeof msg.text === 'string') {
        this.callbacks.onInputTranscript(msg.text);
      } else if (msg.type === 'output_transcript' && typeof msg.text === 'string') {
        this.callbacks.onOutputTranscript(msg.text);
      } else if (msg.type === 'text' && typeof msg.text === 'string') {
        this.callbacks.onOutputTranscript(msg.text);
      } else if (msg.type === 'turn_complete') {
        this.callbacks.onTurnComplete();
      } else if (
        (msg.type === 'tool_call' ||
          msg.type === 'tool_call_start' ||
          msg.type === 'approval_required') &&
        msg.item
      ) {
        this.callbacks.onToolCall(msg.item as ToolTimelineItem);
      } else if (msg.type === 'tool_output_chunk' && typeof msg.callId === 'string') {
        this.callbacks.onToolOutputChunk?.({
          callId: msg.callId,
          stream: msg.stream === 'stderr' || msg.stream === 'diff' ? msg.stream : 'stdout',
          chunk: typeof msg.chunk === 'string' ? msg.chunk : '',
          truncated: Boolean(msg.truncated),
        });
      } else if ((msg.type === 'tool_result' || msg.type === 'tool_call_end') && msg.item) {
        this.callbacks.onToolResult(msg.item as ToolTimelineItem);
      } else if (msg.type === 'error') {
        this.hasErrored = true;
        this.callbacks.onStateChange('failed');
        this.callbacks.onError({
          status: typeof msg.status === 'number' ? msg.status : undefined,
          code: typeof msg.code === 'string' ? msg.code : undefined,
          message: typeof msg.message === 'string' ? msg.message : 'Live WebSocket upstream error',
        });
      } else if (msg.type === 'closed') {
        if (!this.hasErrored) {
          this.callbacks.onStateChange('idle');
        }
        this.stopAudioResources();
      }
    };

    ws.onerror = () => {
      if (!this.hasErrored) {
        this.hasErrored = true;
        this.callbacks.onStateChange('failed');
        this.callbacks.onError({
          code: 'WS_TRANSPORT_ERROR',
          message: `WebSocket connection to ${url} failed.`,
        });
      }
    };

    ws.onclose = (ev) => {
      this.stopAudioResources();
      if (!this.hasErrored) {
        if (ev.code !== 1000 && ev.code !== 1005) {
          this.callbacks.onStateChange('failed');
          this.callbacks.onError({
            status: ev.code,
            message: ev.reason || `Live WebSocket closed unexpectedly (code ${ev.code}).`,
          });
        } else {
          this.callbacks.onStateChange('idle');
        }
      }
    };
  }

  private async startMicrophone(): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      this.micStream = stream;
      const inputCtx = new AudioContext({ sampleRate: 16000 });
      this.inputCtx = inputCtx;
      if (inputCtx.state === 'suspended') {
        await inputCtx.resume();
      }
      const source = inputCtx.createMediaStreamSource(stream);
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      this.sourceNode = source;
      this.processor = processor;

      processor.onaudioprocess = (event) => {
        if (this.micMuted || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const channel = event.inputBuffer.getChannelData(0);
        const base64 = float32ToPcm16Base64(channel);
        this.ws.send(
          JSON.stringify({
            type: 'audio',
            data: base64,
            mimeType: 'audio/pcm;rate=16000',
          })
        );
      };

      source.connect(processor);
      processor.connect(inputCtx.destination);
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      this.callbacks.onError({
        code: 'MIC_CAPTURE_FAILED',
        message: `Microphone capture failed (${msg}). Live session remains open for text and screen frames.`,
      });
    }
  }

  setMicMuted(muted: boolean): void {
    this.micMuted = muted;
  }

  sendText(text: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ type: 'text', text }));
    return true;
  }

  sendVideoFrame(base64Jpeg: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(
      JSON.stringify({
        type: 'video',
        data: base64Jpeg,
        mimeType: 'image/jpeg',
      })
    );
    return true;
  }

  private enqueueAudioChunk(base64Pcm: string): void {
    if (!this.outputCtx) {
      this.outputCtx = new AudioContext({ sampleRate: 24000 });
      this.nextStartTime = this.outputCtx.currentTime;
    }
    if (this.outputCtx.state === 'suspended') {
      void this.outputCtx.resume();
    }

    const float32 = pcm16Base64ToFloat32(base64Pcm);
    if (float32.length === 0) return;

    const buffer = this.outputCtx.createBuffer(1, float32.length, 24000);
    buffer.getChannelData(0).set(float32);

    const src = this.outputCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.outputCtx.destination);

    const now = this.outputCtx.currentTime;
    const startAt = Math.max(now + 0.01, this.nextStartTime);
    src.start(startAt);
    this.nextStartTime = startAt + buffer.duration;

    this.activeSources.push(src);
    src.onended = () => {
      this.activeSources = this.activeSources.filter((s) => s !== src);
    };
  }

  private clearAudioQueue(): void {
    for (const s of this.activeSources) {
      try {
        s.stop();
      } catch {
        // ignore
      }
    }
    this.activeSources = [];
    if (this.outputCtx) {
      this.nextStartTime = this.outputCtx.currentTime;
    }
  }

  private stopAudioResources(): void {
    this.clearAudioQueue();
    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
    if (this.inputCtx) {
      void this.inputCtx.close();
      this.inputCtx = null;
    }
    if (this.outputCtx) {
      void this.outputCtx.close();
      this.outputCtx = null;
    }
  }

  disconnect(notifyIdle = true): void {
    this.stopAudioResources();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close(1000, 'Client disconnected');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (notifyIdle) {
      this.callbacks.onStateChange('idle');
    }
  }
}
