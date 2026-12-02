/**
 * client/src/components/DataSaverToggle.tsx
 * 2026-12-02 W18: Data-saver toggle for member + agent portals.
 *
 * Three-state control: auto (follows navigator.connection.saveData),
 * on (force data-saver), off (disable data-saver).
 *
 * Wires into useAdaptiveNetwork via a shared localStorage key so
 * every consumer sees the same override.
 */

import { Wifi, WifiLow, WifiOff } from "lucide-react";
import { useCallback, useState } from "react";

import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

export type DataSaverMode = "auto" | "on" | "off";

const DATA_SAVER_KEY = "insure_data_saver_mode";
const DATA_SAVER_ESTIMATE_KEY = "insure_data_saved_bytes";

function readMode(): DataSaverMode {
  if (typeof window === "undefined") return "auto";
  return (localStorage.getItem(DATA_SAVER_KEY) as DataSaverMode) || "auto";
}

function saveMode(mode: DataSaverMode): void {
  localStorage.setItem(DATA_SAVER_KEY, mode);
}

export function useDataSaver(): {
  mode: DataSaverMode;
  setMode: (m: DataSaverMode) => void;
  effective: boolean;
  dataSavedBytes: number;
  addSavedEstimate: (bytes: number) => void;
} {
  const [mode, setModeState] = useState<DataSaverMode>(readMode);
  const [dataSavedBytes, setDataSavedBytes] = useState(() => {
    if (typeof window === "undefined") return 0;
    return Number(localStorage.getItem(DATA_SAVER_ESTIMATE_KEY) || "0");
  });

  const setMode = useCallback((m: DataSaverMode) => {
    setModeState(m);
    saveMode(m);
  }, []);

  const addSavedEstimate = useCallback((bytes: number) => {
    setDataSavedBytes((prev) => {
      const next = prev + bytes;
      localStorage.setItem(DATA_SAVER_ESTIMATE_KEY, String(next));
      return next;
    });
  }, []);

  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  const effective: boolean =
    mode === "on" ? true : mode === "off" ? false : !!conn?.saveData;

  return { mode, setMode, effective, dataSavedBytes, addSavedEstimate };
}

export function DataSaverToggle({
  compact = false,
}: {
  compact?: boolean;
}) {
  const { mode, setMode, effective, dataSavedBytes } = useDataSaver();

  const cycle = () => {
    setMode(mode === "auto" ? "on" : mode === "on" ? "off" : "auto");
  };

  const Icon = effective ? WifiLow : mode === "off" ? Wifi : WifiOff;
  const label =
    mode === "auto"
      ? "Data saver (auto)"
      : mode === "on"
        ? "Data saver (on)"
        : "Data saver (off)";

  if (compact) {
    return (
      <button
        onClick={cycle}
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
        aria-label={label}
        title={label}
      >
        <Icon className="h-4 w-4" />
        <span className="sr-only">{label}</span>
      </button>
    );
  }

  return (
    <div className="flex items-center justify-between gap-4 rounded-md border p-3">
      <div className="space-y-0.5">
        <div className="flex items-center gap-2">
          <Icon className="h-4 w-4 text-muted-foreground" />
          <Label htmlFor="data-saver" className="text-sm font-medium">
            Use less data
          </Label>
        </div>
        <p className="text-xs text-muted-foreground">
          {mode === "auto"
            ? "Automatically reduce data usage on slow networks."
            : mode === "on"
              ? "Data saver is always on. Images compressed, no prefetch."
              : "Data saver is off. Full quality images and prefetch enabled."}
        </p>
        {dataSavedBytes > 0 && (
          <p className="text-xs text-pos-green">
            Estimated saved: {(dataSavedBytes / 1024 / 1024).toFixed(1)} MB
          </p>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Switch
          id="data-saver"
          checked={mode === "on"}
          onCheckedChange={(checked) => setMode(checked ? "on" : "off")}
          aria-label="Toggle data saver"
        />
      </div>
    </div>
  );
}

export default DataSaverToggle;
