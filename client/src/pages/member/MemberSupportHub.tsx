/**
 * MemberSupportHub.tsx — W10-C (2026-12-01): /member/support
 *
 * Self-service-first hub: guided actions to existing member journeys,
 * "Talk to a human" CTA with ownership-verified subject picker, and the
 * member's own expert-task list with honest statuses + SLA expectations.
 *
 * Wired to expertRouting.requestHuman + expertRouting.memberView.
 * MemberLayout pattern + trackEvent.
 */
import { useEffect, useState } from "react";
import { Link } from "wouter";
import { trpc } from "@/lib/trpc";
import { trackEvent } from "@/lib/uxTrack";
import MemberLayout, {
  MemberError,
  MemberLoading,
  MemberSection,
} from "./MemberLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  FileText,
  CreditCard,
  RefreshCw,
  FilePenLine,
  LifeBuoy,
  MessageSquare,
  AlertCircle,
  Clock,
  UserCheck,
  ChevronRight,
} from "lucide-react";

type IconComponent = React.ComponentType<{ className?: string }>;

const SELF_SERVICE_ACTIONS: Array<{ label: string; href: string; icon: IconComponent }> = [
  { label: "File a claim", href: "/member/claims", icon: FileText },
  { label: "Make a payment", href: "/member/payments", icon: CreditCard },
  { label: "Renew a policy", href: "/member/renewals", icon: RefreshCw },
  { label: "Request an endorsement", href: "/member/endorsements", icon: FilePenLine },
  { label: "Open a dispute", href: "/member/disputes", icon: AlertCircle },
  { label: "View notifications", href: "/member/notifications", icon: MessageSquare },
];

function fmtSla(due: string | Date | null) {
  if (!due) return "—";
  const diff = new Date(due).getTime() - Date.now();
  const hours = Math.ceil(diff / 3_600_000);
  if (hours < 0) return "Overdue";
  if (hours < 24) return `${hours}h remaining`;
  return `${Math.ceil(hours / 24)}d remaining`;
}

function statusVariant(status: string) {
  switch (status) {
    case "resolved":
      return "secondary" as const;
    case "in_progress":
      return "default" as const;
    case "awaiting_member":
      return "outline" as const;
    case "open":
    case "assigned":
      return "outline" as const;
    default:
      return "outline" as const;
  }
}

export default function MemberSupportHub() {
  useEffect(() => {
    trackEvent("member-support-hub", "form_started");
  }, []);

  const [subjectType, setSubjectType] = useState<string>("general");
  const [subjectId, setSubjectId] = useState<string>("");
  const [reason, setReason] = useState<string>("");
  const [requestError, setRequestError] = useState<string | null>(null);

  const tasksQuery = trpc.expertRouting.memberView.useQuery(undefined, {
    retry: false,
  });
  const claimsQuery = trpc.memberClaims.myClaims.useQuery(undefined, {
    retry: false,
  });
  const policiesQuery = trpc.memberPolicies.myPolicies.useQuery(undefined, {
    retry: false,
  });

  const requestMutation = trpc.expertRouting.requestHuman.useMutation({
    onSuccess: () => {
      setRequestError(null);
      setReason("");
      setSubjectId("");
      trackEvent("member-support-hub", "completed");
      tasksQuery.refetch();
    },
    onError: (err) => setRequestError(err.message),
  });

  const submitRequest = (e: React.FormEvent) => {
    e.preventDefault();
    setRequestError(null);
    if (subjectType === "general") {
      // General requests have no subject ownership; we create a general task.
      // For v1, general is not supported via requestHuman (ownership required).
      setRequestError("Please select a specific claim or policy to get help with.");
      return;
    }
    const sid = Number(subjectId);
    if (!Number.isInteger(sid) || sid <= 0) {
      setRequestError("Select the item you need help with.");
      return;
    }
    if (!reason.trim() || reason.trim().length < 5) {
      setRequestError("Describe why you need help (at least 5 characters).");
      return;
    }
    requestMutation.mutate({
      subjectType: subjectType as "claim" | "policy",
      subjectId: sid,
      reason: reason.trim(),
    });
  };

  const tasks = tasksQuery.data ?? [];
  const claims: Array<{ id: number; claimNumber: string }> = claimsQuery.data?.claims ?? [];
  const policies: Array<{ id: number; policyNumber: string | null }> = policiesQuery.data?.policies ?? [];

  interface SubjectOption { id: number; label: string; }
  const subjectOptions: SubjectOption[] =
    subjectType === "claim"
      ? claims.map((c) => ({ id: c.id, label: c.claimNumber }))
      : subjectType === "policy"
      ? policies.map((p) => ({ id: p.id, label: p.policyNumber ?? `Policy #${p.id}` }))
      : [];

  return (
    <MemberLayout>
      <div className="space-y-6">
        <MemberSection
          title="Support Hub"
          description="Self-service actions and expert help when you need it."
        >
          <div className="grid gap-3 sm:grid-cols-2">
            {SELF_SERVICE_ACTIONS.map((a) => (
              <Link
                key={a.href}
                href={a.href}
                className="flex items-center gap-3 rounded-lg border p-3 hover:bg-muted/50 transition-colors"
                onClick={() => trackEvent("member-support-hub", "recommendation_accepted", { metadata: { route: a.href } })}
              >
                <a.icon className="w-5 h-5 text-muted-foreground" />
                <span className="text-sm font-medium">{a.label}</span>
                <ChevronRight className="w-4 h-4 ml-auto text-muted-foreground" />
              </Link>
            ))}
          </div>
        </MemberSection>

        <MemberSection
          title="Talk to a human"
          description="Request help from an expert for a specific claim or policy."
        >
          <form onSubmit={submitRequest} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <label className="text-sm font-medium">What do you need help with?</label>
                <Select value={subjectType} onValueChange={setSubjectType}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="claim">A claim</SelectItem>
                    <SelectItem value="policy">A policy</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">Select item</label>
                <Select
                  value={subjectId}
                  onValueChange={setSubjectId}
                  disabled={subjectOptions.length === 0}
                >
                  <SelectTrigger>
                    <SelectValue
                      placeholder={
                        subjectOptions.length === 0
                          ? "No items available"
                          : "Select..."
                      }
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {subjectOptions.map((o) => (
                      <SelectItem key={o.id} value={String(o.id)}>
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Reason</label>
              <Textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Describe what you need help with..."
                maxLength={1000}
                rows={3}
              />
            </div>
            {requestError && (
              <p className="text-sm text-red-600">{requestError}</p>
            )}
            <Button
              type="submit"
              disabled={requestMutation.isPending}
              className="w-full sm:w-auto"
            >
              <LifeBuoy className="w-4 h-4 mr-2" />
              {requestMutation.isPending ? "Sending…" : "Request expert help"}
            </Button>
          </form>
        </MemberSection>

        <MemberSection
          title="Your expert requests"
          description="Status of requests you have sent to our expert team."
        >
          {tasksQuery.isLoading ? (
            <MemberLoading label="Loading your requests" />
          ) : tasksQuery.isError ? (
            <MemberError message={tasksQuery.error.message} />
          ) : tasks.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4 text-center">
              You have no open expert requests.
            </p>
          ) : (
            <div className="space-y-3">
              {tasks.map((t) => (
                <Card key={t.id}>
                  <CardHeader className="pb-2">
                    <div className="flex items-center justify-between">
                      <CardTitle className="text-sm font-medium capitalize">
                        {t.domain} — {t.subjectType} #{t.subjectId}
                      </CardTitle>
                      <Badge variant={statusVariant(t.status)}>{t.status}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="pt-0">
                    <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                      {t.expert ? (
                        <span className="flex items-center gap-1">
                          <UserCheck className="w-3.5 h-3.5" />
                          {t.expert.firstName} ({t.expert.role})
                        </span>
                      ) : (
                        <span className="flex items-center gap-1">
                          <UserCheck className="w-3.5 h-3.5" />
                          Assigning…
                        </span>
                      )}
                      <span className="flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5" />
                        {fmtSla(t.slaDueAt)}
                      </span>
                      {t.withExpertSince && (
                        <span>
                          With expert since{" "}
                          {new Date(t.withExpertSince).toLocaleDateString("en-NG")}
                        </span>
                      )}
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </MemberSection>
      </div>
    </MemberLayout>
  );
}
