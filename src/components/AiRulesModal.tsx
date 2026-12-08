"use client";

import { useState } from "react";
import { Plus, RotateCcw, Save, SlidersHorizontal, Trash2, X } from "lucide-react";
import {
  DEFAULT_STUDIO_AI_RULES,
  type CategoryAiRule,
  type StudioAiRulesConfig,
} from "@/lib/ai-rules";

interface AiRulesModalProps {
  initialConfig: StudioAiRulesConfig;
  onSave: (next: StudioAiRulesConfig) => void;
  onClose: () => void;
}

export function AiRulesModal({
  initialConfig,
  onSave,
  onClose,
}: AiRulesModalProps) {
  const [accountNotes, setAccountNotes] = useState(initialConfig.accountNotes);
  const [neverMentionMissingBox, setNeverMentionMissingBox] = useState(
    initialConfig.neverMentionMissingBox
  );
  const [keepClothingStyleCodesInDesc, setKeepClothingStyleCodesInDesc] =
    useState(initialConfig.keepClothingStyleCodesInDesc);
  const [categoryRules, setCategoryRules] = useState<CategoryAiRule[]>(() =>
    initialConfig.categoryRules.map((r) => ({ ...r, matchKeywords: [...r.matchKeywords] }))
  );
  const [keywordsDrafts, setKeywordsDrafts] = useState<Record<string, string>>(
    () =>
      Object.fromEntries(
        initialConfig.categoryRules.map((r) => [
          r.id,
          r.matchKeywords.join(", "),
        ])
      )
  );

  const handleAddRule = () => {
    const id = `custom-${Date.now().toString(36)}`;
    const newRule: CategoryAiRule = {
      id,
      label: "New Category Rule",
      matchKeywords: [],
      instructions: "",
      enabled: true,
    };
    setCategoryRules((prev) => [newRule, ...prev]);
    setKeywordsDrafts((prev) => ({ ...prev, [id]: "" }));
  };

  const handleResetDefaults = () => {
    setAccountNotes(DEFAULT_STUDIO_AI_RULES.accountNotes);
    setNeverMentionMissingBox(DEFAULT_STUDIO_AI_RULES.neverMentionMissingBox);
    setKeepClothingStyleCodesInDesc(
      DEFAULT_STUDIO_AI_RULES.keepClothingStyleCodesInDesc
    );
    setCategoryRules(
      DEFAULT_STUDIO_AI_RULES.categoryRules.map((r) => ({
        ...r,
        matchKeywords: [...r.matchKeywords],
      }))
    );
    setKeywordsDrafts(
      Object.fromEntries(
        DEFAULT_STUDIO_AI_RULES.categoryRules.map((r) => [
          r.id,
          r.matchKeywords.join(", "),
        ])
      )
    );
  };

  const handleCommit = () => {
    const cleanedRules: CategoryAiRule[] = categoryRules
      .map((r) => {
        const rawKw = keywordsDrafts[r.id] ?? r.matchKeywords.join(", ");
        const matchKeywords = rawKw
          .split(",")
          .map((k) => k.trim().toLowerCase())
          .filter(Boolean);
        return {
          ...r,
          label: r.label.trim() || "Custom Category",
          matchKeywords,
          instructions: r.instructions.trim(),
        };
      })
      .filter((r) => r.label.length > 0);

    onSave({
      accountNotes: accountNotes.trim(),
      neverMentionMissingBox,
      keepClothingStyleCodesInDesc,
      categoryRules: cleanedRules,
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-[2px] p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white border border-[#DCE2DF] rounded-2xl shadow-2xl w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#ECEFE9] bg-[#FAFBF9] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4 text-[#0F766E]" />
            <div>
              <h3 className="text-sm font-bold text-[#14151A]">
                Category-Specific AI Rules &amp; Listing Preferences
              </h3>
              <p className="text-[11px] text-[#5C606B]">
                Applied automatically in Single &amp; Batch Studio · Priority: Per-Item Notes &gt; Category Rule &gt; Account Notes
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
        <div className="p-5 overflow-y-auto space-y-5 flex-1">
          {/* Smart Global Switches */}
          <div className="rounded-xl border border-[#E4E4DD] bg-[#FAFBF9] p-3.5 space-y-2.5">
            <div className="text-[11px] font-bold uppercase tracking-wide text-[#444B52]">
              Smart Listing Defaults
            </div>
            <label className="flex items-start gap-2 text-xs text-[#14151A] cursor-pointer">
              <input
                type="checkbox"
                checked={neverMentionMissingBox}
                onChange={(e) => setNeverMentionMissingBox(e.target.checked)}
                className="accent-[#0F766E] rounded mt-0.5"
              />
              <span>
                <strong>Never mention a missing box or packaging</strong> unless the item includes a box or you explicitly type it in Missing/Flaws.
              </span>
            </label>
            <label className="flex items-start gap-2 text-xs text-[#14151A] cursor-pointer">
              <input
                type="checkbox"
                checked={keepClothingStyleCodesInDesc}
                onChange={(e) =>
                  setKeepClothingStyleCodesInDesc(e.target.checked)
                }
                className="accent-[#0F766E] rounded mt-0.5"
              />
              <span>
                <strong>Smart title codes:</strong> put clothing RN/style codes in the description (cleaner titles), while keeping exact model numbers in titles for shoes, electronics, and parts.
              </span>
            </label>
          </div>

          {/* Account-Wide AI Notes */}
          <div>
            <label className="block text-[11px] font-bold uppercase tracking-wide text-[#444B52] mb-1">
              Account-Wide AI Notes (Applies to Every Listing)
            </label>
            <textarea
              rows={2}
              value={accountNotes}
              onChange={(e) => setAccountNotes(e.target.value)}
              placeholder="e.g. Mention smoke-free home, fast same/next business day shipping from Texas, never use exclamation points…"
              className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] bg-white focus:border-[#0F766E] focus:outline-none"
            />
          </div>

          {/* Category Rules List */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#444B52]">
                Per-Category Rules ({categoryRules.filter((r) => r.enabled).length} active)
              </div>
              <button
                type="button"
                onClick={handleAddRule}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#ECFDF5] border border-[#A7F3D0] text-[#0F766E] hover:bg-[#D1FAE5] text-xs font-semibold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Category Rule
              </button>
            </div>

            {categoryRules.map((rule) => (
              <div
                key={rule.id}
                className={`rounded-xl border p-3 space-y-2 transition ${
                  rule.enabled
                    ? "bg-white border-[#DCE2DF]"
                    : "bg-[#F8F9F8] border-[#E8ECEA] opacity-65"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={(e) =>
                        setCategoryRules((prev) =>
                          prev.map((r) =>
                            r.id === rule.id
                              ? { ...r, enabled: e.target.checked }
                              : r
                          )
                        )
                      }
                      className="accent-[#0F766E] rounded"
                      title="Enable or disable this category rule"
                    />
                    <input
                      type="text"
                      value={rule.label}
                      onChange={(e) =>
                        setCategoryRules((prev) =>
                          prev.map((r) =>
                            r.id === rule.id
                              ? { ...r, label: e.target.value }
                              : r
                          )
                        )
                      }
                      placeholder="Category name (e.g. Vintage Jackets)"
                      className="flex-1 px-2 py-1 text-xs font-bold text-[#14151A] rounded border border-[#E4E4DD] focus:border-[#0F766E] focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setCategoryRules((prev) =>
                        prev.filter((r) => r.id !== rule.id)
                      )
                    }
                    className="p-1 text-[#9CA3AF] hover:text-[#B91C1C] cursor-pointer"
                    title="Delete rule"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div>
                  <label className="block text-[10px] font-semibold text-[#6B7280] mb-0.5">
                    TRIGGER KEYWORDS (comma-separated)
                  </label>
                  <input
                    type="text"
                    value={keywordsDrafts[rule.id] ?? rule.matchKeywords.join(", ")}
                    onChange={(e) =>
                      setKeywordsDrafts((prev) => ({
                        ...prev,
                        [rule.id]: e.target.value,
                      }))
                    }
                    placeholder="jacket, coat, parka, blazer"
                    className="w-full px-2.5 py-1 text-[11px] font-mono rounded border border-[#E4E4DD] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-[10px] font-semibold text-[#6B7280] mb-0.5">
                    AI INSTRUCTIONS FOR THIS CATEGORY
                  </label>
                  <textarea
                    rows={2}
                    value={rule.instructions}
                    onChange={(e) =>
                      setCategoryRules((prev) =>
                        prev.map((r) =>
                          r.id === rule.id
                            ? { ...r, instructions: e.target.value }
                            : r
                        )
                      )
                    }
                    placeholder="Write specific instructions for titles, specifics, measurements, or description…"
                    className="w-full px-2.5 py-1.5 text-xs rounded border border-[#E4E4DD] bg-white focus:border-[#0F766E] focus:outline-none"
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[#ECEFE9] bg-[#FAFBF9] flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={handleResetDefaults}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#DDE2DF] bg-white hover:bg-[#F3F4F6] text-xs font-semibold text-[#5C606B] cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset to Reseller Defaults
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-white text-xs font-semibold text-[#444B52] hover:bg-[#F3F4F6] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleCommit}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#0F766E] hover:bg-[#0B5B55] text-white text-xs font-bold shadow-xs cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              Save AI Rules
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
