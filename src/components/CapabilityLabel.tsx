import type {ReactNode} from 'react';
// These denote the minimum capability for a setting, independent of Shield risk and account role.
// Developer label is only rendered by a future server-verified developer section, not inferred from branding.
const presentation={
 user:{label:'User',style:'border-emerald-500/25 bg-emerald-500/[0.07] text-emerald-700 dark:text-emerald-300'},
 admin:{label:'Admin',style:'border-amber-500/25 bg-amber-500/[0.07] text-amber-800 dark:text-amber-300'},
 developer:{label:'Developer',style:'border-red-500/25 bg-red-500/[0.07] text-red-700 dark:text-red-300'},
} as const;
export function CapabilityLabel({level,children}:{level:keyof typeof presentation;children?:ReactNode}){
 const p=presentation[level];return <span data-minimum-capability={level} className={'inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium '+p.style} aria-label={p.label+' setting'}>{p.label}{children}</span>;
}
