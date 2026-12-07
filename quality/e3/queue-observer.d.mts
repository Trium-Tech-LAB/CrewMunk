import type { Pool } from "../../packages/db/dist/index.js";
export function calibrateQueueObserver(pool: Pool): Promise<{ signalObserved: true }>;
