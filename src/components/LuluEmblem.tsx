import type {CompanionAsset} from '../shared/companion';
import {LuluCustomArtwork} from './CompanionArtwork';
const emblemSrc = '/lulu-logo.png';
const livePortraitSrc = emblemSrc;

interface LuluEmblemProps {
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
  livePortrait?: boolean;
  customPortrait?:{owner:string;asset:CompanionAsset};
}

export function LuluEmblem({ size = 'lg', className = '', livePortrait = false, customPortrait }: LuluEmblemProps) {
  const dims =
    size === 'xs'
      ? 'h-5 w-5'
      : size === 'sm'
        ? 'h-7 w-7'
        : size === 'md'
          ? 'h-9 w-9'
          : 'h-24 w-24';

  const rimClass =
    size === 'lg'
      ? 'ring-1 ring-[var(--accent-ring)] shadow-[0_0_44px_-10px_var(--accent-glow),0_0_16px_-4px_var(--accent-glow-soft)]'
      : size === 'xs'
        ? 'ring-1 ring-[var(--accent-ring)]'
        : 'ring-1 ring-[var(--accent-ring)] shadow-[0_0_14px_-4px_var(--accent-glow-soft)]';

  return (
    <div
      className={`relative shrink-0 rounded-full overflow-hidden bg-[var(--bg-surface)] ${rimClass} ${dims} ${className}`}
    >
      {customPortrait?<LuluCustomArtwork key={customPortrait.owner+':'+customPortrait.asset.id} {...customPortrait} fallback={emblemSrc} alt={livePortrait?'Lulu face portrait':'Lulu Chat portrait'}/>:<img
        src={livePortrait ? livePortraitSrc : emblemSrc}
        alt={livePortrait ? 'Lulu face portrait' : 'Lulu Chat portrait'}
        referrerPolicy="no-referrer"
        className="h-full w-full rounded-full object-cover object-top"
      />}
    </div>
  );
}

/** Default branding only; independent of the optional per-account companion. */
export function LuluWelcomePortrait() {
  return <img src="/lulu-original.png" alt="Lulu standing portrait" referrerPolicy="no-referrer" className="lulu-welcome-portrait" />;
}
