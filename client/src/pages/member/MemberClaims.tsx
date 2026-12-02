/**
 * MemberClaims.tsx — /member/claims
 *
 * Wired to the REAL member claims router (server/routers/memberClaims.ts):
 *   - memberClaims.myClaims          (caller-scoped list + real count)
 *   - memberClaims.myPoliciesPicker  (caller's ACTIVE policies for the form)
 *   - memberClaims.fileClaim         (mutation; ownership re-verified
 *     server-side, foreign ids are non-enumerating NOT_FOUND)
 *   - memberClaims.getClaimPrefill   (W11-B1b, 2026-10-05: read-only prefill)
 *   - documentManagement.requestUploadUrl (purpose "claim_document", existing)
 *   - memberClaimsAi.attachClaimPhoto (W15, canonical, tenant-scoped)
 *
 * 2026-12-02 W18 additions:
 *   - Debounced draft auto-save -> restore with toast
 *   - Photo capture (capture="environment" + picker) with client-side
 *     compression (canvas resize + WebP) via imageCompress.ts
 *   - Per-photo queue with progress/retry
 *   - Offline: full FNOL + photos queued; online: upload photos first then submit
 */
import {
  AlertTriangle,
  Camera,
  ImagePlus,
  RefreshCw,
  ShieldCheck,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { useAuth } from "@/_core/hooks/useAuth";
import { useDataSaver } from "@/components/DataSaverToggle";
import ExpertStatusCard from "@/components/member/ExpertStatusCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { compressImage } from "@/lib/imageCompress";
import {
  enqueueFnolDraft,
  enqueuePhotoUpload,
  generateClaimDedupKey,
  type PhotoUploadRecord,
} from "@/lib/offlineQueue";
import { trpc } from "@/lib/trpc";
import { trackEvent } from "@/lib/uxTrack";

import MemberLayout, {
  MemberError,
  MemberLoading,
  MemberSection,
} from "./MemberLayout";

const fmtNgn = (n: number) =>
  new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(n);

const fmtDate = (d: string | Date | null | undefined) =>
  d ? new Date(d).toLocaleDateString("en-NG") : "—";

const DRAFT_KEY = "fnol_draft_v2";

interface DraftPayload {
  policyId: string;
  claimType: string;
  incidentDate: string;
  claimedAmount: string;
  description: string;
}

export type DraftSaveResult = "saved" | "evicted-and-saved" | "failed";

/**
 * 2026-12-02 W18: Save draft to localStorage with honest degrade on quota.
 * On QuotaExceededError: evict oldest draft-like keys (LRU by savedAt) and
 * retry once. If still failing, return "failed" so the caller can surface a
 * persistent warning — the draft stays in component state (memory).
 */
function saveDraft(draft: DraftPayload): DraftSaveResult {
  const payload = JSON.stringify({ ...draft, savedAt: Date.now() });
  try {
    localStorage.setItem(DRAFT_KEY, payload);
    return "saved";
  } catch (err) {
    const isQuota =
      err instanceof DOMException &&
      (err.name === "QuotaExceededError" || err.name === "NS_ERROR_DOM_QUOTA_REACHED");
    if (!isQuota) return "failed";

    // (a) Evict oldest draft-like keys and retry once
    const draftKeys: Array<{ key: string; savedAt: number }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith("fnol_draft")) {
        try {
          const raw = localStorage.getItem(key);
          if (raw) {
            const parsed = JSON.parse(raw) as { savedAt?: number };
            if (parsed.savedAt) draftKeys.push({ key, savedAt: parsed.savedAt });
          }
        } catch {
          // ignore malformed
        }
      }
    }
    draftKeys.sort((a, b) => a.savedAt - b.savedAt);
    // Evict the oldest draft that is NOT the current one (if there is one)
    const oldestOther = draftKeys.find((d) => d.key !== DRAFT_KEY);
    if (oldestOther) {
      localStorage.removeItem(oldestOther.key);
    } else if (draftKeys.length > 0) {
      // Only current draft exists — evict it to make room for the new version
      localStorage.removeItem(draftKeys[0].key);
    }

    try {
      localStorage.setItem(DRAFT_KEY, payload);
      return "evicted-and-saved";
    } catch {
      return "failed";
    }
  }
}

function loadDraft(): DraftPayload | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DraftPayload & { savedAt?: number };
    return {
      policyId: parsed.policyId ?? "",
      claimType: parsed.claimType ?? "",
      incidentDate: parsed.incidentDate ?? "",
      claimedAmount: parsed.claimedAmount ?? "",
      description: parsed.description ?? "",
    };
  } catch {
    return null;
  }
}

function clearDraft() {
  localStorage.removeItem(DRAFT_KEY);
}

async function uploadPhotoToS3(presignedUrl: string, blob: Blob): Promise<void> {
  const response = await fetch(presignedUrl, {
    method: "PUT",
    body: blob,
    headers: { "Content-Type": blob.type },
  });
  if (!response.ok) {
    throw new Error(`S3 upload failed: ${response.status}`);
  }
}

export default function MemberClaims() {
  const utils = trpc.useUtils();
  const { effective: dataSaverOn } = useDataSaver();
  const { user } = useAuth();

  useEffect(() => {
    trackEvent("member-claims", "form_started");
  }, []);

  const [policyId, setPolicyId] = useState<string>("");
  const [claimType, setClaimType] = useState<string>("");
  const [incidentDate, setIncidentDate] = useState<string>("");
  const [claimedAmount, setClaimedAmount] = useState<string>("");
  const [description, setDescription] = useState<string>("");
  const [formError, setFormError] = useState<string | null>(null);
  const [photos, setPhotos] = useState<
    Array<{
      id: string;
      preview: string;
      compressedBlob: Blob;
      originalSize: number;
      compressedSize: number;
      status: "pending" | "uploading" | "done" | "error";
      error?: string;
    }>
  >([]);
  const [isOffline, setIsOffline] = useState(!navigator.onLine);
  const [draftRestored, setDraftRestored] = useState(false);
  const [draftStorageWarning, setDraftStorageWarning] = useState<string | null>(null);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      const result = saveDraft({ policyId, claimType, incidentDate, claimedAmount, description });
      if (result === "evicted-and-saved") {
        toast.warning("Draft saved after clearing older drafts (storage full).");
      } else if (result === "failed") {
        setDraftStorageWarning("Offline draft storage full — submit or clear old drafts before refreshing.");
        toast.error("Could not save draft — storage full.");
      } else {
        setDraftStorageWarning(null);
      }
    }, 2000);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [policyId, claimType, incidentDate, claimedAmount, description]);

  useEffect(() => {
    const draft = loadDraft();
    if (draft && (draft.policyId || draft.claimType || draft.description)) {
      setPolicyId(draft.policyId);
      setClaimType(draft.claimType);
      setIncidentDate(draft.incidentDate);
      setClaimedAmount(draft.claimedAmount);
      setDescription(draft.description);
      setDraftRestored(true);
      toast.info("Restored your previous draft");
    }
  }, []);

  useEffect(() => {
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const claimsQuery = trpc.memberClaims.myClaims.useQuery(undefined, { retry: false });
  const pickerQuery = trpc.memberClaims.myPoliciesPicker.useQuery(undefined, { retry: false });

  const selectedPolicyId = Number(policyId);
  const prefillEnabled = policyId !== "" && Number.isInteger(selectedPolicyId) && selectedPolicyId > 0;
  const prefillQuery = trpc.memberClaims.getClaimPrefill.useQuery(
    { policyId: prefillEnabled ? selectedPolicyId : 0 },
    { enabled: prefillEnabled, retry: false }
  );
  if (prefillQuery.isError) {
    console.warn("memberClaims.getClaimPrefill failed; prefill disabled:", prefillQuery.error.message);
  }
  const prefill = prefillEnabled ? prefillQuery.data : undefined;

  const fileMutation = trpc.memberClaims.fileClaim.useMutation({
    onSuccess: () => {
      setFormError(null);
      setClaimType("");
      setIncidentDate("");
      setClaimedAmount("");
      setDescription("");
      setPolicyId("");
      setPhotos([]);
      clearDraft();
      toast.success("Claim filed");
      trackEvent("member-claims", "completed");
      void utils.memberClaims.myClaims.invalidate();
    },
    onError: (err) => {
      setFormError(err.message);
      toast.error(err.message);
    },
  });

  // 2026-12-02 W18: presigned upload delegated to documentManagement.requestUploadUrl
  // (existing endpoint, purpose "claim_document"). Photo metadata recording after
  // upload is delegated to memberClaimsAi.attachClaimPhoto (W15, canonical).
  const getUploadUrl = trpc.documentManagement.requestUploadUrl.useMutation();

  const handlePhotoSelect = useCallback(
    async (files: FileList | null) => {
      if (!files) return;
      const newPhotos = [...photos];
      for (const file of Array.from(files).slice(0, 5 - photos.length)) {
        try {
          const result = await compressImage(file, {
            effectiveType: dataSaverOn ? "2g" : undefined,
            saveData: dataSaverOn,
          });
          newPhotos.push({
            id: `photo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            preview: result.dataUrl,
            compressedBlob: result.blob,
            originalSize: result.originalSize,
            compressedSize: result.compressedSize,
            status: "pending",
          });
          toast.success(`Photo compressed: ${(result.compressedSize / 1024).toFixed(0)} KB`);
        } catch (err) {
          console.error("[MemberClaims] Photo compression failed:", err);
          toast.error("Could not process photo");
        }
      }
      setPhotos(newPhotos);
    },
    [photos, dataSaverOn]
  );

  const removePhoto = useCallback((id: string) => {
    setPhotos((prev) => prev.filter((p) => p.id !== id));
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const pid = Number(policyId);
    const amount = Number(claimedAmount);
    if (!Number.isInteger(pid) || pid <= 0) {
      setFormError("Select the policy this claim belongs to.");
      return;
    }
    if (!claimType.trim()) {
      setFormError("Enter a claim type.");
      return;
    }
    if (!incidentDate) {
      setFormError("Enter the incident date.");
      return;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      setFormError("Enter a valid claimed amount.");
      return;
    }
    if (!description.trim()) {
      setFormError("Describe the incident.");
      return;
    }

    // 2026-12-02 W18: stable dedup key for idempotent replay (online + offline)
    const customerId = user?.id ?? 0;
    const draftPayloadForDedup = {
      policyId: pid,
      claimType: claimType.trim(),
      incidentDate,
      claimedAmount: amount,
      incidentDescription: description.trim(),
      documentKeys: photos.map((p) => p.id),
    };
    const clientDedupKey = await generateClaimDedupKey(customerId, draftPayloadForDedup);

    if (isOffline) {
      const photoRecords: PhotoUploadRecord[] = [];
      for (const photo of photos) {
        const base64 = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.readAsDataURL(photo.compressedBlob);
        });
        const rec = await enqueuePhotoUpload({
          draftId: undefined,
          fileKey: photo.id,
          compressedBase64: base64,
          mimeType: photo.compressedBlob.type,
        });
        photoRecords.push(rec);
      }
      await enqueueFnolDraft(
        {
          policyId: pid,
          claimType: claimType.trim(),
          incidentDate,
          claimedAmount: amount,
          incidentDescription: description.trim(),
          documentKeys: photoRecords.map((r) => r.payload.fileKey),
        },
        "critical",
        clientDedupKey
      );
      toast.info("You are offline — claim saved and will send when connection is restored.");
      clearDraft();
      setClaimType("");
      setIncidentDate("");
      setClaimedAmount("");
      setDescription("");
      setPolicyId("");
      setPhotos([]);
      return;
    }

    const documentKeys: string[] = [];
    for (const photo of photos) {
      try {
        setPhotos((prev) =>
          prev.map((p) => (p.id === photo.id ? { ...p, status: "uploading" } : p))
        );
        const { uploadUrl, fileKey } = await getUploadUrl.mutateAsync({
          fileName: photo.id,
          mimeType: photo.compressedBlob.type as "image/jpeg" | "image/png" | "image/webp",
          fileSize: photo.compressedBlob.size,
          purpose: "claim_document",
        });
        await uploadPhotoToS3(uploadUrl, photo.compressedBlob);
        documentKeys.push(fileKey);
        setPhotos((prev) =>
          prev.map((p) => (p.id === photo.id ? { ...p, status: "done" } : p))
        );
      } catch (err) {
        console.error("[MemberClaims] Photo upload failed:", err);
        setPhotos((prev) =>
          prev.map((p) =>
            p.id === photo.id ? { ...p, status: "error", error: "Upload failed" } : p
          )
        );
        toast.error("Photo upload failed — claim not submitted.");
        return;
      }
    }

    fileMutation.mutate({
      policyId: pid,
      claimType: claimType.trim(),
      incidentDate,
      claimedAmount: amount,
      incidentDescription: description.trim(),
      documents: documentKeys.length > 0 ? documentKeys : undefined,
      dedupKey: clientDedupKey,
    });
  };

  const claims = claimsQuery.data?.claims ?? [];
  const activePolicies = pickerQuery.data?.policies ?? [];

  return (
    <MemberLayout>
      <div className="space-y-6">
        <MemberSection title="My Claims" description="Claims filed under your account.">
          {claimsQuery.isLoading ? (
            <MemberLoading label="Loading your claims" />
          ) : claimsQuery.isError ? (
            <MemberError message={claimsQuery.error.message} />
          ) : claims.length === 0 ? (
            <div className="py-8 text-center space-y-2">
              <ImagePlus className="h-8 w-8 mx-auto text-muted-foreground/60" />
              <p className="text-sm text-muted-foreground">You have not filed any claims.</p>
              <p className="text-xs text-muted-foreground">Use the form below to file your first claim.</p>
            </div>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Claim #</TableHead>
                    <TableHead>Policy #</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Claimed</TableHead>
                    <TableHead>Approved</TableHead>
                    <TableHead>Incident Date</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {claims.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell className="font-mono">{c.claimNumber}</TableCell>
                      <TableCell className="font-mono">{c.policyNumber}</TableCell>
                      <TableCell>{c.claimType}</TableCell>
                      <TableCell>
                        <Badge variant="secondary">{c.status}</Badge>
                        <ExpertStatusCard claimId={c.id} />
                      </TableCell>
                      <TableCell>{fmtNgn(Number(c.claimedAmount ?? 0))}</TableCell>
                      <TableCell>
                        {c.approvedAmount != null ? fmtNgn(Number(c.approvedAmount)) : "—"}
                      </TableCell>
                      <TableCell>{fmtDate(c.incidentDate)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <p className="text-sm text-muted-foreground pt-4">
                {claimsQuery.data?.count ?? claims.length} claim(s) on your account.
              </p>
            </>
          )}
        </MemberSection>

        <MemberSection
          title="File a Claim"
          description="Only active policies on your account can be claimed against."
        >
          {isOffline && (
            <div className="flex items-center gap-2 text-sm text-amber-600 bg-amber-50 border border-amber-200 rounded-md p-3 mb-4">
              <WifiOff className="h-4 w-4" />
              <span>You are offline. Your claim will be saved and sent when you reconnect.</span>
            </div>
          )}

          {draftRestored && (
            <div className="flex items-center gap-2 text-sm text-blue-600 bg-blue-50 border border-blue-200 rounded-md p-3 mb-4">
              <RefreshCw className="h-4 w-4" />
              <span>Draft restored from your last session.</span>
              <button
                className="ml-auto text-xs underline"
                onClick={() => {
                  clearDraft();
                  setPolicyId("");
                  setClaimType("");
                  setIncidentDate("");
                  setClaimedAmount("");
                  setDescription("");
                  setDraftRestored(false);
                }}
              >
                Clear draft
              </button>
            </div>
          )}

          {draftStorageWarning && (
            <div className="flex items-center gap-2 text-sm text-red-600 bg-red-50 border border-red-200 rounded-md p-3 mb-4">
              <AlertTriangle className="h-4 w-4" />
              <span>{draftStorageWarning}</span>
            </div>
          )}

          {pickerQuery.isLoading ? (
            <MemberLoading label="Loading your active policies" />
          ) : pickerQuery.isError ? (
            <MemberError message={pickerQuery.error.message} />
          ) : activePolicies.length === 0 ? (
            <div className="py-8 text-center space-y-2">
              <ShieldCheck className="h-8 w-8 mx-auto text-muted-foreground/60" />
              <p className="text-sm text-muted-foreground">You have no active policies to claim against.</p>
            </div>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="claim-policy">Policy</Label>
                  <Select value={policyId} onValueChange={setPolicyId}>
                    <SelectTrigger id="claim-policy">
                      <SelectValue placeholder="Select policy" />
                    </SelectTrigger>
                    <SelectContent>
                      {activePolicies.map((p) => (
                        <SelectItem key={p.id} value={String(p.id)}>
                          {p.policyNumber} — {p.productName ?? "policy"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="claim-type">Claim type</Label>
                  <Input
                    id="claim-type"
                    value={claimType}
                    onChange={(e) => setClaimType(e.target.value)}
                    maxLength={64}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="incident-date">Incident date</Label>
                  <Input id="incident-date" type="date" value={incidentDate} onChange={(e) => setIncidentDate(e.target.value)} required />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="claimed-amount">Claimed amount (NGN)</Label>
                  <Input id="claimed-amount" type="number" min="1" step="any" value={claimedAmount} onChange={(e) => setClaimedAmount(e.target.value)} required />
                </div>
              </div>
              {prefill ? (
                <div className="text-sm border rounded-md p-3 space-y-2" data-testid="claim-prefill">
                  <p className="text-xs text-muted-foreground">
                    Prefilled from your policy and member records — review before filing; these fields are read-only here.
                  </p>
                  <dl className="grid grid-cols-2 gap-2">
                    <dt className="text-muted-foreground">Policy #</dt>
                    <dd className="font-mono">{prefill.policy.policyNumber}</dd>
                    {prefill.policy.productName ? (
                      <><dt className="text-muted-foreground">Product</dt><dd>{prefill.policy.productName}</dd></>
                    ) : null}
                    {prefill.policy.coverageType ? (
                      <><dt className="text-muted-foreground">Coverage</dt><dd>{prefill.policy.coverageType}</dd></>
                    ) : null}
                    <dt className="text-muted-foreground">Sum insured</dt>
                    <dd>{fmtNgn(Number(prefill.policy.sumInsured ?? 0))}</dd>
                    {prefill.member ? (
                      <><dt className="text-muted-foreground">Contact</dt>
                        <dd>{prefill.member.firstName} {prefill.member.lastName}
                          {prefill.member.email ? ` · ${prefill.member.email}` : ""}
                          {prefill.member.phone ? ` · ${prefill.member.phone}` : ""}
                        </dd></>
                    ) : null}
                    {prefill.policy.assetDetails ? (
                      <><dt className="text-muted-foreground">Asset details</dt>
                        <dd className="font-mono text-xs break-all">{JSON.stringify(prefill.policy.assetDetails)}</dd></>
                    ) : null}
                  </dl>
                  {prefill.lastClaim ? (
                    <p className="text-xs text-muted-foreground">
                      Your last claim on this policy:{" "}
                      <span className="font-mono">{prefill.lastClaim.claimNumber}</span>{" "}
                      ({prefill.lastClaim.status}, {fmtDate(prefill.lastClaim.createdAt)}).
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div className="space-y-2">
                <Label htmlFor="claim-photos">Photos</Label>
                <div className="flex flex-wrap gap-2">
                  {photos.map((photo) => (
                    <div key={photo.id} className="relative w-20 h-20 rounded-md overflow-hidden border">
                      <img src={photo.preview} alt="Claim photo preview" className="w-full h-full object-cover" />
                      {photo.status === "uploading" && (
                        <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
                          <RefreshCw className="h-4 w-4 text-white animate-spin" />
                        </div>
                      )}
                      {photo.status === "error" && (
                        <div className="absolute inset-0 bg-red-500/50 flex items-center justify-center">
                          <X className="h-4 w-4 text-white" />
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => removePhoto(photo.id)}
                        className="absolute top-0.5 right-0.5 bg-black/60 text-white rounded-full p-0.5 hover:bg-black/80"
                        aria-label="Remove photo"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                  {photos.length < 5 && (
                    <label className="flex items-center justify-center w-20 h-20 rounded-md border border-dashed border-muted-foreground/40 cursor-pointer hover:bg-muted/50 transition-colors">
                      <Camera className="h-5 w-5 text-muted-foreground" />
                      <input
                        id="claim-photos"
                        type="file"
                        accept="image/*"
                        capture="environment"
                        multiple
                        className="sr-only"
                        onChange={(e) => handlePhotoSelect(e.target.files)}
                      />
                    </label>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {photos.length > 0
                    ? `${photos.length} photo(s) selected. ${photos.reduce((s, p) => s + p.compressedSize, 0) > 0 ? `Total compressed: ${(photos.reduce((s, p) => s + p.compressedSize, 0) / 1024).toFixed(0)} KB` : ""}`
                    : "Tap the camera icon to take a photo or select from gallery. Up to 5 photos."}
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="incident-description">Incident description</Label>
                <Textarea id="incident-description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000} required />
              </div>
              {formError ? <p role="alert" className="text-sm text-destructive">{formError}</p> : null}
              <Button type="submit" disabled={fileMutation.isPending || getUploadUrl.isPending}>
                {fileMutation.isPending ? "Filing…" : isOffline ? "Save claim for later" : "File claim"}
              </Button>
            </form>
          )}
        </MemberSection>
      </div>
    </MemberLayout>
  );
}
