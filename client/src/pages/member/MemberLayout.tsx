/**
 * MemberLayout.tsx — /member/* portal shell.
 *
 * Route guard: every member page requires an authenticated session
 * (member = authenticated platform user; the member* tRPC routers are all
 * protectedProcedure and enforce caller scoping server-side).
 *
 * 2026-12-02 W18:
 *   - Mobile bottom nav (5 primary items, thumb-reachable)
 *   - Safe-area padding for notched devices
 *   - DataSaverToggle in header
 */
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeftRight,
  Bell,
  CloudSun,
  CreditCard,
  FilePenLine,
  FileSignature,
  FileText,
  LifeBuoy,
  PiggyBank,
  RefreshCw,
  ScanFace,
  ShieldCheck,
  Smartphone,
  Star,
  Store,
  User,
  UserPlus,
  Users,
  Wallet,
} from "lucide-react";
import type { ReactNode } from "react";
import { Link, useLocation } from "wouter";

import { useAuth } from "@/_core/hooks/useAuth";
import { DataSaverToggle } from "@/components/DataSaverToggle";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useIsMobile } from "@/hooks/useThemePersistence";
import { useUxTracking } from "@/lib/uxTrack";

import { NextActionsPanel } from "./NextActionsPanel";
import { Omnibox } from "./Omnibox";

const NAV_ITEMS = [
  { href: "/member/quotes", label: "Quotes", icon: FileSignature },
  { href: "/member/policies", label: "Policies", icon: ShieldCheck },
  { href: "/member/renewals", label: "Renewals", icon: RefreshCw },
  { href: "/member/beneficiaries", label: "Beneficiaries", icon: Users },
  { href: "/member/endorsements", label: "Endorsements", icon: FilePenLine },
  { href: "/member/claims", label: "Claims", icon: FileText },
  { href: "/member/payments", label: "Payments", icon: CreditCard },
  { href: "/member/wallet", label: "Wallet", icon: Wallet },
  { href: "/member/savings", label: "Savings", icon: PiggyBank },
  { href: "/member/loyalty", label: "Loyalty", icon: Star },
  { href: "/member/referrals", label: "Referrals", icon: UserPlus },
  { href: "/member/support", label: "Support", icon: LifeBuoy },
  { href: "/member/notifications", label: "Notifications", icon: Bell },
  { href: "/member/disputes", label: "Disputes", icon: AlertCircle },
  { href: "/member/identity", label: "Identity", icon: ScanFace },
  { href: "/member/airtime", label: "Mobile Money", icon: Smartphone },
  { href: "/member/fx", label: "FX Rates", icon: ArrowLeftRight },
  { href: "/member/parametric", label: "Parametric", icon: CloudSun },
  { href: "/member/products", label: "Marketplace", icon: Store },
  { href: "/member/profile", label: "Profile", icon: User },
];

const MOBILE_NAV_ITEMS = [
  { href: "/member/policies", label: "Policies", icon: ShieldCheck },
  { href: "/member/claims", label: "Claims", icon: FileText },
  { href: "/member/payments", label: "Pay", icon: CreditCard },
  { href: "/member/wallet", label: "Wallet", icon: Wallet },
  { href: "/member/profile", label: "Profile", icon: User },
];

export function MemberLoading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="space-y-3" aria-busy="true" aria-label={label}>
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

export function MemberError({ message }: { message: string }) {
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-destructive">
          <AlertTriangle className="h-5 w-5" /> Unable to load data
        </CardTitle>
        <CardDescription>{message}</CardDescription>
      </CardHeader>
    </Card>
  );
}

export default function MemberLayout({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const { user, loading, error } = useAuth({
    redirectOnUnauthenticated: true,
    redirectPath: `/member/login?returnTo=${encodeURIComponent(location)}`,
  });
  useUxTracking();
  const isMobile = useIsMobile(768);

  if (loading) {
    return (
      <div className="container max-w-5xl mx-auto py-10 px-4">
        <MemberLoading label="Checking your session" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="container max-w-5xl mx-auto py-10 px-4">
        <MemberError message={error.message} />
      </div>
    );
  }

  if (!user) {
    return (
      <div className="container max-w-5xl mx-auto py-10 px-4">
        <MemberLoading label="Redirecting to sign in" />
      </div>
    );
  }

  return (
    <div className="container max-w-5xl mx-auto py-6 px-4 space-y-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold">Member Portal</h1>
          <p className="text-sm text-muted-foreground">
            Signed in as {user.name ?? user.email ?? "member"}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <DataSaverToggle compact />
          <nav aria-label="Member portal" className="hidden sm:block">
            <div className="flex flex-wrap gap-2">
              {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
                const active = location.startsWith(href);
                return (
                  <Link key={href} href={href}>
                    <Button
                      variant={active ? "default" : "outline"}
                      size="sm"
                      aria-current={active ? "page" : undefined}
                    >
                      <Icon className="h-4 w-4 mr-1" />
                      {label}
                    </Button>
                  </Link>
                );
              })}
            </div>
          </nav>
        </div>
      </header>
      <Omnibox />
      <NextActionsPanel />
      <main>{children}</main>

      {isMobile && (
        <nav
          aria-label="Member mobile navigation"
          className="fixed bottom-0 left-0 right-0 z-50 bg-background/95 backdrop-blur-sm border-t"
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        >
          <div className="flex items-center justify-around px-2 py-2">
            {MOBILE_NAV_ITEMS.map(({ href, label, icon: Icon }) => {
              const active = location.startsWith(href);
              return (
                <Link key={href} href={href}>
                  <button
                    className={`flex flex-col items-center gap-0.5 px-3 py-1 rounded-md transition-colors ${
                      active ? "text-primary" : "text-muted-foreground hover:text-foreground"
                    }`}
                    aria-current={active ? "page" : undefined}
                  >
                    <Icon className="h-5 w-5" />
                    <span className="text-[10px] font-medium">{label}</span>
                  </button>
                </Link>
              );
            })}
          </div>
        </nav>
      )}
    </div>
  );
}

export function MemberSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
