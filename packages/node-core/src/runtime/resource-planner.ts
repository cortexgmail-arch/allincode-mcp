import os from "node:os";
import type { NetworkMode, SessionResources } from "@allincode/shared";

export interface HostResourceCeilings {
  maxCpu: number;
  maxRamGb: number;
  maxDiskGb: number;
  hostTotalCores: number;
  hostTotalRamMb: number;
}

export interface ContainerResourcePlan {
  cpu_cores: number;
  estimated_ram_mb: number;
  safety_margin_pct: number;
  reserved_ram_mb: number;
  disk_quota_gb: number;
  clamped_by_ceiling: boolean;
  network_mode: NetworkMode;
}

function parsePositiveEnvNumber(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function readHostResourceCeilings(env: NodeJS.ProcessEnv = process.env): HostResourceCeilings {
  const detectedCores = Math.max(1, os.cpus().length || 2);
  const detectedRamMb = Math.max(1024, Math.floor(os.totalmem() / (1024 * 1024)));

  // Full-Capacity Policy: preserve 1 core and ~15% RAM for host OS on capable workstations.
  const defaultMaxCpu = detectedCores >= 2 ? detectedCores - 1 : 1;
  const defaultMaxRamGb =
    detectedRamMb >= 2048
      ? Math.max(1, Math.floor((detectedRamMb * 0.85) / 1024))
      : Math.max(1, detectedRamMb / 1024);

  const maxCpu = Math.max(1, Math.floor(parsePositiveEnvNumber(env.MAX_CPU, defaultMaxCpu)));
  const maxRamGb = parsePositiveEnvNumber(env.MAX_RAM_GB, defaultMaxRamGb);
  const maxDiskGb = parsePositiveEnvNumber(env.MAX_DISK_GB, 20);

  return {
    maxCpu,
    maxRamGb,
    maxDiskGb,
    hostTotalCores: detectedCores,
    hostTotalRamMb: detectedRamMb
  };
}

/**
 * Deterministic container resource & safety-margin planner.
 * Applies a 10–25% RAM safety margin (default 15%):
 *   reserved_ram_mb = Math.ceil(ram_gb_estimate * 1024 * (1 + safety_margin_pct / 100))
 * Clamps against host ceilings while preserving OS headroom on multi-core hosts.
 */
export function planContainerResources(
  requested?: Partial<SessionResources>,
  ceilings: HostResourceCeilings = readHostResourceCeilings()
): ContainerResourcePlan {
  const rawMargin = requested?.safety_margin_pct ?? 15;
  const safetyMarginPct = Math.min(Math.max(10, rawMargin), 25);

  const rawEstimatedGb = requested?.ram_gb_estimate ?? 2.0;
  const estimatedRamMb = Math.ceil(rawEstimatedGb * 1024);
  const unclippedReservedMb = Math.ceil(rawEstimatedGb * 1024 * (1 + safetyMarginPct / 100));

  const ceilingRamMb = Math.floor(ceilings.maxRamGb * 1024);
  const hostSafeRamMb =
    ceilings.hostTotalRamMb >= 2048
      ? Math.floor(ceilings.hostTotalRamMb * 0.85)
      : ceilings.hostTotalRamMb;
  const effectiveMaxRamMb = Math.max(256, Math.min(ceilingRamMb, hostSafeRamMb));

  const hostSafeCpu = ceilings.hostTotalCores >= 2 ? ceilings.hostTotalCores - 1 : 1;
  const effectiveMaxCpu = Math.max(1, Math.min(Math.floor(ceilings.maxCpu), hostSafeCpu));

  // Default to full available project capacity (never starving capable workstations).
  const requestedCpu = requested?.cpu_cores ?? effectiveMaxCpu;
  const cpuCores = Math.min(Math.max(1, Math.floor(requestedCpu)), effectiveMaxCpu);
  const reservedRamMb = Math.min(Math.max(256, unclippedReservedMb), effectiveMaxRamMb);

  const clampedByCeiling =
    requestedCpu > effectiveMaxCpu || unclippedReservedMb > effectiveMaxRamMb;

  return {
    cpu_cores: cpuCores,
    estimated_ram_mb: estimatedRamMb,
    safety_margin_pct: safetyMarginPct,
    reserved_ram_mb: reservedRamMb,
    disk_quota_gb: Math.max(1, Math.floor(ceilings.maxDiskGb)),
    clamped_by_ceiling: clampedByCeiling,
    network_mode: requested?.network_mode ?? "scoped"
  };
}
