/**
 * ExpertStatusCard.tsx — W10-C (2026-12-01)
 *
 * Embedded in MemberClaims.tsx (3-line additive edit). Shows a compact
 * expert-assignment status when the member's claim has an open expert
 * task. Self-queries expertRouting.memberView and filters by claimId.
 *
 * Privacy: displays only expert first name + role + SLA expectation.
 * No staff email, phone, or internal notes are ever rendered.
 */
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Clock, UserCheck } from "lucide-react";

function fmtSla(due: string | Date | null) {
  if (!due) return "—";
  const diff = new Date(due).getTime() - Date.now();
  const hours = Math.ceil(diff / 3_600_000);
  if (hours < 0) return "Overdue";
  if (hours < 24) return `${hours}h`;
  return `${Math.ceil(hours / 24)}d`;
}

export default function ExpertStatusCard({ claimId }: { claimId: number }) {
  const tasksQuery = trpc.expertRouting.memberView.useQuery(undefined, {
    retry: false,
  });

  if (tasksQuery.isLoading || tasksQuery.isError || !tasksQuery.data) {
    return null;
  }

  const task = tasksQuery.data.find(
    (t) => t.subjectType === "claim" && t.subjectId === claimId
  );
  if (!task) return null;

  const isOverdue =
    task.slaDueAt && new Date(task.slaDueAt).getTime() < Date.now();

  return (
    <div className="mt-1.5 flex items-center gap-2 text-xs">
      <UserCheck className="w-3.5 h-3.5 text-muted-foreground" />
      <span className="text-muted-foreground">With expert</span>
      {task.expert ? (
        <span className="font-medium text-foreground">
          {task.expert.firstName} ({task.expert.role})
        </span>
      ) : (
        <span className="text-muted-foreground">Assigning…</span>
      )}
      <span className="flex items-center gap-1">
        <Clock className="w-3 h-3" />
        <Badge variant={isOverdue ? "destructive" : "outline"} className="text-[10px] px-1 py-0">
          {fmtSla(task.slaDueAt)}
        </Badge>
      </span>
    </div>
  );
}
