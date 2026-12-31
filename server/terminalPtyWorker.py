"""Fixed server-owned NDJSON to a real PTY, executed only inside the strict worker."""
import base64
import errno
import fcntl
import json
import os
import pty
import selectors
import signal
import struct
import sys
import termios

MAX_FRAME = 20000
MAX_QUEUE = 16384
rows, cols = 30, 100
shell = '/bin/bash' if os.access('/bin/bash', os.X_OK) else '/bin/sh'

def emit(kind, **fields):
    sys.stdout.write(json.dumps({'type': kind, **fields}, separators=(',', ':')) + '\n')
    sys.stdout.flush()

def dimensions(fd):
    return struct.unpack('HHHH', fcntl.ioctl(fd, termios.TIOCGWINSZ, b'\0' * 8))[:2]

def resize(fd, r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
    return dimensions(fd)

exec_read, exec_write = os.pipe2(os.O_CLOEXEC)
pid, master = pty.fork()
if pid == 0:
    os.close(exec_read)
    env = dict(os.environ)
    env.update(TERM='dumb', PS1='lulu$ ', PS2='> ')
    args = [shell, '--noprofile', '--norc', '-i'] if shell == '/bin/bash' else [shell, '-i']
    try:
        os.execve(shell, args, env)
    except OSError as exc:
        os.write(exec_write, str(exc).encode('utf-8')[:160])
        os._exit(127)
os.close(exec_write)
exec_error = os.read(exec_read, 256)
os.close(exec_read)
if exec_error:
    os.close(master)
    os.waitpid(pid, 0)
    emit('failure', error='Shell exec failed: '+exec_error.decode('utf-8', errors='replace'))
    sys.exit(127)

sel = selectors.DefaultSelector()
pending = []
buffer = b''
ended = False
status = None
try:
    os.set_blocking(master, False)
    os.set_blocking(0, False)
    rows, cols = resize(master, rows, cols)
    sel.register(master, selectors.EVENT_READ, 'pty')
    sel.register(0, selectors.EVENT_READ, 'control')
    emit('ready', tty=os.isatty(master), shell=shell, rows=rows, cols=cols,
         commands={name: os.access(file, os.X_OK) for name, file in {
             'bash':'/bin/bash', 'python3':'/usr/bin/python3', 'git':'/usr/bin/git',
             'node':'/usr/local/bin/node', 'stty':'/usr/bin/stty', 'tty':'/usr/bin/tty'}.items()})
    def update():
        if not ended:
            sel.modify(master, selectors.EVENT_READ | (selectors.EVENT_WRITE if pending else 0), 'pty')
    def frame(raw):
        request = json.loads(raw)
        if not isinstance(request, dict) or type(request.get('id')) is not int:
            raise ValueError('Invalid terminal control frame')
        ident = request['id']
        action = request.get('action')
        if action == 'resize' and set(request) == {'id','action','rows','cols'}:
            r, c = request['rows'], request['cols']
            if type(r) is not int or type(c) is not int or not (5 <= r <= 100 and 20 <= c <= 240):
                raise ValueError('Invalid terminal dimensions')
            r, c = resize(master, r, c)
            emit('ack', id=ident, rows=r, cols=c)
            return
        if action == 'interrupt' and set(request) == {'id','action'}:
            data = b'\x03'
        elif action == 'write' and set(request) == {'id','action','input'} and isinstance(request['input'], str):
            data = request['input'].encode('utf-8')
            if not (1 <= len(data) <= 8193) or any(x < 32 and x not in (9,10) or x == 127 for x in data):
                raise ValueError('Invalid terminal input')
        else:
            raise ValueError('Invalid terminal control action')
        if ended or sum(len(x[1]) for x in pending) + len(data) > MAX_QUEUE:
            raise ValueError('Terminal input queue unavailable')
        pending.append([ident, data])
        update()
    while True:
        for key, mask in sel.select(0.1):
            if key.data == 'control':
                raw = os.read(0, 8192)
                if not raw:
                    raise EOFError('Terminal controller disconnected')
                buffer += raw
                while b'\n' in buffer:
                    raw, buffer = buffer.split(b'\n', 1)
                    if len(raw) > MAX_FRAME: raise ValueError('Terminal control frame too large')
                    frame(raw)
                if len(buffer) > MAX_FRAME: raise ValueError('Terminal control frame too large')
            else:
                if mask & selectors.EVENT_READ:
                    try: data = os.read(master, 4096)
                    except BlockingIOError:
                        continue
                    except OSError as exc:
                        if exc.errno != errno.EIO: raise
                        data = b''
                    if not data:
                        sel.unregister(master)
                        ended = True
                    else:
                        emit('output', data=base64.b64encode(data).decode('ascii'))
                if not ended and mask & selectors.EVENT_WRITE and pending:
                    ident, data = pending[0]
                    try: count = os.write(master, data)
                    except BlockingIOError: count = 0
                    if count == len(data):
                        pending.pop(0)
                        emit('ack', id=ident)
                    elif count:
                        pending[0][1] = data[count:]
                    update()
        if status is None:
            done, value = os.waitpid(pid, os.WNOHANG)
            if done: status = value
        if status is not None and ended:
            code = os.waitstatus_to_exitcode(status)
            emit('exit', code=code if code >= 0 else None, signal=-code if code < 0 else None)
            sys.exit(code if code >= 0 else 128 - code)
except (OSError, ValueError, EOFError) as exc:
    emit('failure', error=str(exc)[:160])
    sys.exit(1)
finally:
    sel.close()
    os.close(master)
    if status is None:
        try: os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError: pass
        try: os.waitpid(pid, 0)
        except ChildProcessError: pass
