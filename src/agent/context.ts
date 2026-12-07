import type { Address } from '../config.js';
import type { UsdPrice } from '../price.js';
import type { Risk } from '../risk.js';

/** What one loop iteration works with. */
export interface TickContext {
  /** Unix seconds at the start of the tick. */
  now: number;
  /** True unless the send function would go live right now (see liveAllowedNow in src/sender.ts). */
  dryRun: boolean;
  risk: Risk;
  /** The AGENT wallet's public address. */
  agent: Address;
  /** HYPE/USD with its source, null when no source answered. */
  price: UsdPrice | null;
}
