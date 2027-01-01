export const COMPANION_UPLOAD_BYTES=4*1024*1024;
export const COMPANION_MAX_DIMENSION=2048;
export const COMPANION_MAX_ASSETS=8;
export const COMPANION_STORAGE_BYTES=16*1024*1024;
export const COMPANION_IMAGE_TYPES=['image/png','image/jpeg','image/webp'] as const;
export interface CompanionAsset {id:string;name:string;width:number;height:number;bytes:number;createdAt:string;archivedAt?:string;}
export interface CompanionGallery {ownerId:string;selectedId:string|null;portraitId:string|null;assets:CompanionAsset[];}
