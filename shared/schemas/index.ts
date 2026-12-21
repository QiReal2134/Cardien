/* ==========================================================================
   Shared Zod Schemas & API Envelope Barrel
   ========================================================================== */

export * from './auth';
export * from './post';
export * from './chat';
export * from './upload';
export * from './report';
export * from './feedback';
export * from './admin';
export * from './blog';
export * from './toys';
export * from './game';

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: unknown;
}

export interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

export interface ApiErrorEnvelope {
  success: false;
  error: ApiErrorBody;
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;
