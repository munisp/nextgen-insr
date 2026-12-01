/**
 * ExpertInbox.tsx — W10-C (2026-12-01): /admin/expert-inbox
 *
 * Cross-domain expert queue: domain tabs, priority/SLA ordering, SLA breach
 * badges, capacity indicators, claim/assign actions, resolve dialog requiring
 * summary. Pattern: ClaimsQueuePage.tsx (W8-B) for the honest-state table
 * skeleton; shadcn Dialog for the resolve flow.
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";

const DOMAINS = [
  { key: "claims", label: "Claims" },
  { key: "underwriting", label: "Underwriting" },
  { key: "servicing", label: "Servicing" },
  { key: "onboarding", label: "Onboarding" },
  { key: "complaints", label: "Complaints" },
] as const;

function fmtDate(d: string | Date | null) {
  return d ? new Date(d).toLocaleDateString("en-NG") : "—";
}

function fmtTimeLeft(due: string | Date | null) {
  if (!due) return "—";
  const diff = new Date(due).getTime() - Date.now();
  const hours = Math.ceil(diff / 3_600_000);
  if (hours < 0) return "Overdue";
  if (hours < 1) return "<1h";
  if (hours < 24) return `${hours}h`;
  return `${Math.ceil(hours / 24)}d`;
}

export default function ExpertInbox() {
  const [domain, setDomain] = useState<string>("claims");
  const [showMineOnly, setShowMineOnly] = useState(false);
  const [resolveTaskId, setResolveTaskId] = useState<number | null>(null);
  const [resolveSummary, setResolveSummary] = useState("");
  const [assignTaskId, setAssignTaskId] = useState<number | null>(null);
  const [assignExpertId, setAssignExpertId] = useState<string>("");

  const utils = trpc.useUtils();

  const queueQuery = trpc.expertRouting.queue.useQuery(
    { domain: domain as any, includeMine: !showMineOnly, limit: 50, offset: 0 },
    { retry: false }
  );

  const myTasksQuery = trpc.expertRouting.myTasks.useQuery(undefined, {
    retry: false,
  });

  const claimMutation = trpc.expertRouting.claimTask.useMutation({
    onSuccess: () => {
      toast.success("Task claimed");
      utils.expertRouting.queue.invalidate();
      utils.expertRouting.myTasks.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const assignMutation = trpc.expertRouting.assign.useMutation({
    onSuccess: () => {
      toast.success("Task assigned");
      setAssignTaskId(null);
      setAssignExpertId("");
      utils.expertRouting.queue.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const resolveMutation = trpc.expertRouting.resolve.useMutation({
    onSuccess: () => {
      toast.success("Task resolved");
      setResolveTaskId(null);
      setResolveSummary("");
      utils.expertRouting.queue.invalidate();
      utils.expertRouting.myTasks.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const statusMutation = trpc.expertRouting.updateStatus.useMutation({
    onSuccess: () => {
      utils.expertRouting.queue.invalidate();
      utils.expertRouting.myTasks.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  // Capacity: count my active tasks per domain from myTasks data
  const myActiveByDomain = new Map<string, number>();
  if (myTasksQuery.data) {
    for (const t of myTasksQuery.data) {
      if (["open", "assigned", "in_progress", "awaiting_member"].includes(t.status)) {
        myActiveByDomain.set(t.domain, (myActiveByDomain.get(t.domain) ?? 0) + 1);
      }
    }
  }

  const activeDomainCount = myActiveByDomain.get(domain) ?? 0;

  return (
    <div className="p-6 max-w-6xl mx-auto">
      <h1 className="text-2xl font-semibold mb-1">Expert Inbox</h1>
      <p className="text-sm text-muted-foreground mb-4">
        Cross-domain queue — SLA breaches surface first. Your active load:{" "}
        <strong>{activeDomainCount}</strong> in <strong>{domain}</strong>.
      </p>

      <div className="flex flex-wrap gap-3 items-center mb-4">
        {DOMAINS.map((d) => (
          <button
            key={d.key}
            onClick={() => setDomain(d.key)}
            className={`px-3 py-1.5 text-sm rounded-md border transition-colors ${
              domain === d.key
                ? "bg-foreground text-background border-foreground"
                : "bg-background hover:bg-muted/50"
            }`}
          >
            {d.label}
          </button>
        ))}
        <label className="flex items-center gap-1 text-sm ml-auto">
          <input
            type="checkbox"
            checked={showMineOnly}
            onChange={(e) => setShowMineOnly(e.target.checked)}
          />
          Mine only
        </label>
      </div>

      {queueQuery.isLoading && <p className="text-sm">Loading queue…</p>}
      {queueQuery.error && (
        <p className="text-sm text-red-600">
          Failed to load queue: {queueQuery.error.message}
        </p>
      )}

      {queueQuery.data && (
        <table className="w-full text-sm border-collapse">
          <thead>
            <tr className="text-left border-b">
              <th className="py-2 pr-3">ID</th>
              <th className="py-2 pr-3">Subject</th>
              <th className="py-2 pr-3">Priority</th>
              <th className="py-2 pr-3">Status</th>
              <th className="py-2 pr-3">Assigned</th>
              <th className="py-2 pr-3">SLA</th>
              <th className="py-2 pr-3">Created</th>
              <th className="py-2 pr-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {queueQuery.data.map((t: any) => (
              <tr
                key={t.id}
                className={`border-b hover:bg-muted/40 ${
                  t.slaBreached ? "bg-red-50/50" : ""
                }`}
              >
                <td className="py-2 pr-3 font-mono">#{t.id}</td>
                <td className="py-2 pr-3">
                  {t.subjectType} #{t.subjectId}
                </td>
                <td className="py-2 pr-3">
                  <Badge
                    variant={
                      t.priority === "urgent"
                        ? "destructive"
                        : t.priority === "high"
                        ? "default"
                        : "outline"
                    }
                  >
                    {t.priority}
                  </Badge>
                </td>
                <td className="py-2 pr-3">{t.status}</td>
                <td className="py-2 pr-3">
                  {t.expertName ? (
                    <span>
                      {t.expertName.split(" ")[0]} ({t.expertRole})
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </td>
                <td className="py-2 pr-3">
                  {t.slaBreached ? (
                    <span className="text-red-600 font-medium">BREACHED</span>
                  ) : t.slaDueSoon ? (
                    <span className="text-amber-600 font-medium">
                      {fmtTimeLeft(t.slaDueAt)}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">
                      {fmtTimeLeft(t.slaDueAt)}
                    </span>
                  )}
                </td>
                <td className="py-2 pr-3">{fmtDate(t.createdAt)}</td>
                <td className="py-2 pr-3">
                  <div className="flex flex-wrap gap-1">
                    {t.status === "open" && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => claimMutation.mutate({ taskId: t.id })}
                        disabled={claimMutation.isPending}
                      >
                        Claim
                      </Button>
                    )}
                    {t.status !== "resolved" && t.status !== "cancelled" && (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setAssignTaskId(t.id);
                            setAssignExpertId("");
                          }}
                        >
                          Assign
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setResolveTaskId(t.id)}
                        >
                          Resolve
                        </Button>
                        {t.status === "assigned" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              statusMutation.mutate({
                                taskId: t.id,
                                status: "in_progress",
                              })
                            }
                          >
                            Start
                          </Button>
                        )}
                        {t.status === "in_progress" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              statusMutation.mutate({
                                taskId: t.id,
                                status: "awaiting_member",
                              })
                            }
                          >
                            Await member
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {queueQuery.data.length === 0 && (
              <tr>
                <td colSpan={8} className="py-6 text-center text-muted-foreground">
                  No tasks in this queue.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}

      {/* Resolve Dialog */}
      <Dialog open={resolveTaskId !== null} onOpenChange={() => setResolveTaskId(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Resolve task #{resolveTaskId}</DialogTitle>
            <DialogDescription>
              Provide a resolution summary (minimum 20 characters). This is
              recorded in the audit trail.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={resolveSummary}
            onChange={(e) => setResolveSummary(e.target.value)}
            placeholder="Describe how the issue was resolved..."
            rows={4}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setResolveTaskId(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (resolveTaskId != null) {
                  resolveMutation.mutate({
                    taskId: resolveTaskId,
                    resolutionSummary: resolveSummary,
                  });
                }
              }}
              disabled={
                resolveMutation.isPending || resolveSummary.trim().length < 20
              }
            >
              Resolve
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Assign Dialog */}
      <Dialog open={assignTaskId !== null} onOpenChange={() => setAssignTaskId(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Assign task #{assignTaskId}</DialogTitle>
            <DialogDescription>
              Enter the expert user ID to assign this task to. Capacity is
              checked server-side.
            </DialogDescription>
          </DialogHeader>
          <Select
            value={assignExpertId}
            onValueChange={setAssignExpertId}
          >
            <SelectTrigger>
              <SelectValue placeholder="Select expert…" />
            </SelectTrigger>
            <SelectContent>
              {/* In a real deployment this would be a user picker; v1 uses
                  a manual ID entry via the select for simplicity. */}
              <SelectItem value="manual">Enter user ID manually</SelectItem>
            </SelectContent>
          </Select>
          {assignExpertId === "manual" && (
            <input
              type="number"
              className="border rounded px-2 py-1 text-sm w-full"
              placeholder="Expert user ID"
              onChange={(e) => setAssignExpertId(e.target.value)}
            />
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setAssignTaskId(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                const id = Number(assignExpertId);
                if (assignTaskId != null && Number.isInteger(id) && id > 0) {
                  assignMutation.mutate({ taskId: assignTaskId, expertUserId: id });
                }
              }}
              disabled={assignMutation.isPending || !assignExpertId || assignExpertId === "manual"}
            >
              Assign
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
