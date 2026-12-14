"use client";

import {
  AlertTriangle,
  Check,
  Eraser,
  Loader2,
  RefreshCw,
  Shirt,
  Sparkles,
  Wand2,
  X,
} from "lucide-react";

export type StudioAiPhotoMode =
  | "ghost_mannequin"
  | "erase_clutter"
  | "studio_polish";

interface GhostMannequinModalProps {
  mode?: StudioAiPhotoMode;
  originalDataUrl: string;
  generatedDataUrl: string | null;
  isLoading: boolean;
  errorMessage: string | null;
  modelUsed?: string | null;
  onKeepAsCover: (dataUrl: string) => void;
  onReplacePhoto: (dataUrl: string) => void;
  onRegenerate: () => void;
  onClose: () => void;
}

const MODE_COPY: Record<
  StudioAiPhotoMode,
  {
    title: string;
    subtitle: string;
    previewLabel: string;
    loadingTitle: string;
    loadingSub: string;
  }
> = {
  ghost_mannequin: {
    title: "AI Ghost Mannequin Cover Photo (Clothing)",
    subtitle:
      "Side-by-side accuracy check before keeping · Non-destructive (your original stays as Photo #2)",
    previewLabel: "Ghost Mannequin Preview (Cover #1)",
    loadingTitle: "Building 3D Ghost Mannequin cover shot…",
    loadingSub: "Removing hanger/background & shaping collar (~8–15s)",
  },
  erase_clutter: {
    title: "Nano Banana 3 · Erase Hanger & Clutter",
    subtitle:
      "Removes hangers, clips, hands & background mess while keeping your exact item authentic",
    previewLabel: "Cleaned Photo Preview",
    loadingTitle: "Erasing hanger & background clutter…",
    loadingSub: "Cleaning surroundings while preserving item details (~8–15s)",
  },
  studio_polish: {
    title: "Nano Banana 3 · Studio Lighting Polish",
    subtitle:
      "Upgrades dim/yellow lighting to crisp daylight studio quality without hiding honest wear",
    previewLabel: "Studio Polish Preview",
    loadingTitle: "Polishing studio lighting & clarity…",
    loadingSub: "Balancing daylight white-balance & sharpening detail (~8–15s)",
  },
};

export function GhostMannequinModal({
  mode = "ghost_mannequin",
  originalDataUrl,
  generatedDataUrl,
  isLoading,
  errorMessage,
  modelUsed,
  onKeepAsCover,
  onReplacePhoto,
  onRegenerate,
  onClose,
}: GhostMannequinModalProps) {
  const copy = MODE_COPY[mode];
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-[2px] p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isLoading) onClose();
      }}
    >
      <div className="bg-white border border-[#DCE2DF] rounded-2xl shadow-2xl w-full max-w-3xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#ECEFE9] bg-[#FAFBF9] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-[#EEF2FF] border border-[#C7D2FE] text-[#4338CA] flex items-center justify-center">
              {mode === "erase_clutter" ? (
                <Eraser className="w-4 h-4" />
              ) : mode === "studio_polish" ? (
                <Wand2 className="w-4 h-4" />
              ) : (
                <Shirt className="w-4 h-4" />
              )}
            </div>
            <div>
              <h3 className="text-sm font-bold text-[#14151A]">
                {copy.title}
              </h3>
              <p className="text-[11px] text-[#5C606B]">
                {copy.subtitle}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-[#5F666D] hover:bg-[#EDF1EE] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          {errorMessage && (
            <div className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#991B1B] flex items-center justify-between gap-2">
              <span>{errorMessage}</span>
              <button
                type="button"
                onClick={onRegenerate}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white border border-[#FCA5A5] text-[#991B1B] font-semibold hover:bg-[#FEE2E2] cursor-pointer shrink-0"
              >
                <RefreshCw className="w-3 h-3" />
                Retry
              </button>
            </div>
          )}

          {/* Side-by-side Before / After */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5C606B]">
                Original Photo (Kept as #2)
              </div>
              <div className="aspect-square rounded-xl border border-[#DCE1DE] bg-[#FAFBF9] overflow-hidden flex items-center justify-center">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={originalDataUrl}
                  alt="Original product photo"
                  className="w-full h-full object-contain"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wide text-[#4338CA] inline-flex items-center gap-1">
                  <Sparkles className="w-3 h-3" />
                  {copy.previewLabel}
                </span>
                {modelUsed && (
                  <span className="text-[10px] font-mono text-[#7C858D]">
                    {modelUsed}
                  </span>
                )}
              </div>
              <div className="aspect-square rounded-xl border-2 border-[#C7D2FE] bg-white overflow-hidden flex items-center justify-center">
                {isLoading ? (
                  <div className="flex flex-col items-center gap-2.5 p-6 text-center">
                    <Loader2 className="w-7 h-7 animate-spin text-[#4338CA]" />
                    <div className="text-xs font-semibold text-[#14151A]">
                      {copy.loadingTitle}
                    </div>
                    <div className="text-[11px] text-[#5C606B]">
                      {copy.loadingSub}
                    </div>
                  </div>
                ) : generatedDataUrl ? (
                  /* eslint-disable-next-line @next/next/no-img-element */
                  <img
                    src={generatedDataUrl}
                    alt="Ghost mannequin preview"
                    className="w-full h-full object-contain"
                  />
                ) : (
                  <div className="text-xs text-[#7C858D] p-6 text-center">
                    Preview unavailable — click Retry below.
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Reseller Guardrail Checklist */}
          <div className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-3.5 py-2.5 flex items-start gap-2 text-[11px] text-[#92400E]">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#D97706]" />
            <span>
              <strong>Quick INAD check:</strong> Verify logos, button/zipper count,
              fabric color, and any visible flaws match the original before keeping.
              Choosing <strong>Keep as Cover #1</strong> puts this shot first while
              keeping your original unedited photo right behind it as Photo #2.
            </span>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[#ECEFE9] bg-[#FAFBF9] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isLoading}
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-white text-xs font-semibold text-[#5C606B] hover:bg-[#F3F4F6] disabled:opacity-50 cursor-pointer"
            >
              Discard
            </button>
            <button
              type="button"
              disabled={isLoading}
              onClick={onRegenerate}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#C7D2FE] bg-[#EEF2FF] text-xs font-semibold text-[#4338CA] hover:bg-[#E0E7FF] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Regenerate
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {generatedDataUrl && !isLoading && (
              <>
                <button
                  type="button"
                  onClick={() => onReplacePhoto(generatedDataUrl)}
                  className="px-3 py-1.5 rounded-lg border border-[#DDE2DF] bg-white hover:border-[#0F766E] text-xs font-semibold text-[#444B52] cursor-pointer"
                >
                  Replace This Photo
                </button>
                <button
                  type="button"
                  onClick={() => onKeepAsCover(generatedDataUrl)}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#4338CA] hover:bg-[#3730A3] text-white text-xs font-bold shadow-xs cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  Keep as Cover #1 (Keep Original as #2)
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
