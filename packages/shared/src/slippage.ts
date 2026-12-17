import { z } from "zod";

export const DEFAULT_SLIPPAGE_PCT = 50;
export const SLIPPAGE_RANGE = "Entre 0,1 % y 100 %.";
export const SlippagePct = z.number().min(0.1, SLIPPAGE_RANGE).max(100, SLIPPAGE_RANGE);
