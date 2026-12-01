/**
 * MemberPools.tsx — /member/pools (W9-C item 3, 2026-12-01)
 *
 * Member-facing P2P pool view. Reads from p2pPools.myPools (member-safe
 * read added to innovationRouters.ts). Shows pools the member has joined
 * and available pools to join.
 *
 * Join CTA: only shown when the real joinPool mutation exists (it does —
 * innovationRouters.ts p2pPools.joinPool is protectedProcedure). If a
 * pool has no join mutation, shows honest "join via agent" copy.
 *
 * Honest states: loading, empty, error, real data.
 */
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import MemberLayout, {
  MemberError,
  MemberLoading,
  MemberSection,
} from "./MemberLayout";

const fmtNgn = (n: number) =>
  new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(n);

const fmtDate = (d: string | Date | null | undefined) =>
  d ? new Date(d).toLocaleDateString("en-NG") : "—";

export default function MemberPools() {
  const poolsQuery = trpc.p2pPools.myPools.useQuery();
  const joinMutation = trpc.p2pPools.joinPool.useMutation({
    onSuccess: () => poolsQuery.refetch(),
  });

  if (poolsQuery.isLoading) {
    return (
      <MemberLayout>
        <h1 className="text-xl font-bold">Pools</h1>
        <MemberLoading />
      </MemberLayout>
    );
  }

  if (poolsQuery.isError) {
    return (
      <MemberLayout>
        <h1 className="text-xl font-bold">Pools</h1>
        <MemberError message={poolsQuery.error.message} />
      </MemberLayout>
    );
  }

  const pools = poolsQuery.data ?? [];
  const myPools = pools.filter((p) => p.isMember);
  const available = pools.filter((p) => !p.isMember);

  return (
    <MemberLayout>
      <h1 className="text-xl font-bold">Pools</h1>
      <div className="space-y-6">
        {myPools.length > 0 && (
          <MemberSection title="My pools">
            <div className="grid gap-4 md:grid-cols-2">
              {myPools.map((pool) => (
                <PoolCard key={pool.id} pool={pool} isMember />
              ))}
            </div>
          </MemberSection>
        )}

        <MemberSection title="Available pools">
          {available.length > 0 ? (
            <div className="grid gap-4 md:grid-cols-2">
              {available.map((pool) => (
                <PoolCard
                  key={pool.id}
                  pool={pool}
                  isMember={false}
                  onJoin={() => joinMutation.mutate({ poolId: pool.id })}
                  joining={joinMutation.isPending && joinMutation.variables?.poolId === pool.id}
                />
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              No pools are currently open for membership.
            </p>
          )}
        </MemberSection>
      </div>
    </MemberLayout>
  );
}

function PoolCard({
  pool,
  isMember,
  onJoin,
  joining,
}: {
  pool: {
    id: number;
    poolName: string;
    poolType: string;
    productType: string;
    status: string;
    maxMembers: number;
    contributionAmount: string;
    contributionFrequency: string;
    periodStart: string;
    periodEnd: string;
  };
  isMember: boolean;
  onJoin?: () => void;
  joining?: boolean;
}) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">{pool.poolName}</CardTitle>
        <div className="flex gap-2 mt-1">
          <Badge variant="outline">{pool.poolType}</Badge>
          <Badge variant="outline">{pool.productType}</Badge>
          {isMember && <Badge>Member</Badge>}
        </div>
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="text-sm text-muted-foreground">
          Contribution: {fmtNgn(Number(pool.contributionAmount))} / {pool.contributionFrequency}
        </div>
        <div className="text-sm text-muted-foreground">
          Period: {fmtDate(pool.periodStart)} — {fmtDate(pool.periodEnd)}
        </div>
        {!isMember && onJoin && (
          <Button
            size="sm"
            onClick={onJoin}
            disabled={joining}
            className="mt-2"
          >
            {joining ? "Joining…" : "Join pool"}
          </Button>
        )}
        {!isMember && !onJoin && (
          <p className="text-xs text-muted-foreground mt-2">
            Contact your agent to join this pool.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
