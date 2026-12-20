import { resend } from '@mailmesh/adapter-resend';
import { brevo } from '@mailmesh/adapter-brevo';
import type { EmailProviderAdapter } from '@mailmesh/core';

/** Adding an adapter requires registering its factory and running the shared contract. */
const factories = { resend, brevo } satisfies Record<string, (token:string)=>EmailProviderAdapter>;
export type ProviderKind = keyof typeof factories;
export const providerKinds = Object.keys(factories) as ProviderKind[];
export const createAdapter = (kind:ProviderKind, token:string) => factories[kind](token);
