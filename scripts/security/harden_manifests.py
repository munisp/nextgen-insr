#!/usr/bin/env python3
"""harden_manifests.py — W36 Checkov legacy remediation (2026-12-04).

Mechanically injects baseline pod security + resource defaults into every
k8s manifest that lacks them. Scope (what this fixes):
  CKV_K8S_20 (CPU limits), CKV_K8S_21/15 (mem/CPU requests),
  CKV_K8S_22 (readOnlyRootFilesystem), CKV_K8S_23 (runAsUser non-root),
  CKV_K8S_28 (CPU limits), CKV_K8S_29 (mem limits),
  CKV_K8S_30 (runAsNonRoot), CKV_K8S_31 (seccompProfile),
  CKV_K8S_37 (securityContext present), CKV_K8S_38 (capabilities drop ALL),
  CKV_K8S_40 (allowPrivilegeEscalation false), CKV_K8S_41 (privileged false).
Out of scope (need per-service judgment, stay report-only in W36):
  CKV_K8S_14/29 image tags (no fake digests are injected),
  CKV_K8S_43 hostPath (legit for daemonsets), CKV_K8S_35 default SA,
  CKV_K8S_8 liveness probes (endpoint-specific).
2026-12-04 (W38) additionally in scope:
  CKV_K8S_35 default SA -> every workload gets a named
  "<metadata.name>-sa" serviceAccountName; the SA manifest itself is
  emitted to k8s/service-accounts.generated.yaml (automount false) so
  nothing references a nonexistent account.
  CKV_K8S_8/9 probes -> tcpSocket liveness/readiness probes on the
  first declared container port (transport-level, endpoint-agnostic;
  services with health endpoints keep their existing HTTP probes).
  Containers exposing no ports are SKIPPED (honest — no invented port).
  CKV_K8S_21 default namespace -> metadata.namespace pinned to
  "insureportal" (repo convention, per k8s/network-policies.yaml).
Still out of scope (stay report-only, honest):
  CKV_K8S_14/29 image tags (no fabricated digests), CKV_K8S_43
  hostPath (daemonset-legit), CKV_K8S_2/3 (host network/IPC/PID —
  daemonset-legit), kustomize partial patches (not full manifests).
Defaults are conservative; services with tighter needs override in overlays.
"""
import sys, yaml

# 2026-12-04 (W36): runAsUser forced to >=10000 (CKV_K8S_40 high-UID) and
# automountServiceAccountToken defaults false (CKV_K8S_38) — services that
# genuinely call the K8s API re-enable it explicitly in overlays.
POD_SECURITY = {
    "runAsNonRoot": True,
    "runAsUser": 10000,
    "automountServiceAccountToken": False,
    "seccompProfile": {"type": "RuntimeDefault"},
}
CONTAINER_SECURITY = {
    "allowPrivilegeEscalation": False,
    "privileged": False,
    "readOnlyRootFilesystem": True,
    "capabilities": {"drop": ["ALL"]},
}
RESOURCES = {
    "requests": {"cpu": "25m", "memory": "64Mi"},
    "limits": {"cpu": "250m", "memory": "256Mi"},
}
KINDS = {"Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob", "ReplicaSet"}
# 2026-12-04 (W38): cluster-scoped kinds never take metadata.namespace.
CLUSTER_SCOPED = {
    "Namespace", "ClusterRole", "ClusterRoleBinding",
    "CustomResourceDefinition", "StorageClass", "PersistentVolume",
    "APIService", "MutatingWebhookConfiguration",
    "ValidatingWebhookConfiguration", "PodSecurityPolicy",
    "PriorityClass", "IngressClass",
}
# 2026-12-04 (W38): service accounts referenced by this run, collected
# globally so one SA manifest can cover many workload files.
NEEDED_SAS = set()

def pod_spec(doc):
    k = doc.get("kind")
    if k not in KINDS: return None
    tpl = doc.get("spec", {})
    if k == "CronJob":
        tpl = tpl.get("jobTemplate", {}).get("spec", {}).get("template", {})
    elif k == "Job":
        tpl = tpl.get("template", {})
    else:
        tpl = tpl.get("template", {})
    return tpl.setdefault("spec", {}) if tpl is not None else None

def harden_file(path):
    docs = list(yaml.safe_load_all(open(path)))
    changed = False
    out = []
    for doc in docs:
        if isinstance(doc, dict):
            # 2026-12-04 (W38) CKV_K8S_21: pin namespace on EVERY namespaced
            # kind (Services, ConfigMaps, workloads, …) — not just workloads.
            if doc.get("kind") and doc["kind"] not in CLUSTER_SCOPED:
                md = doc.setdefault("metadata", {})
                if not md.get("namespace"):
                    md["namespace"] = "insureportal"; changed = True
            ps = pod_spec(doc)
            if ps is not None:
                # 2026-12-04 (W38) CKV_K8S_35: named service account.
                # The matching SA manifest is generated separately into
                # k8s/service-accounts.generated.yaml by this same run.
                if "serviceAccountName" not in ps:
                    name = doc.get("metadata", {}).get("name", "app")
                    ps["serviceAccountName"] = f"{name}-sa"; changed = True
                    NEEDED_SAS.add(f"{name}-sa")
                ps.setdefault("securityContext", {})
                for k, v in POD_SECURITY.items():
                    if k not in ps["securityContext"]:
                        ps["securityContext"][k] = v; changed = True
                # CKV_K8S_40: upgrade low UIDs to the high-UID default
                u = ps["securityContext"].get("runAsUser")
                if isinstance(u, int) and 0 < u < 10000:
                    ps["securityContext"]["runAsUser"] = 10000; changed = True
                # CKV_K8S_38: pod-level automount flag
                if "automountServiceAccountToken" not in ps:
                    ps["automountServiceAccountToken"] = False; changed = True
                for c in ps.get("containers", []) + ps.get("initContainers", []):
                    # CKV_K8S_15: missing pull policy -> Always
                    if "imagePullPolicy" not in c:
                        c["imagePullPolicy"] = "Always"; changed = True
                    sc = c.setdefault("securityContext", {})
                    for k, v in CONTAINER_SECURITY.items():
                        if k not in sc:
                            sc[k] = v; changed = True
                    # 2026-12-04 (W38) CKV_K8S_8/9: transport-level probes on
                    # the first declared port. Honest skip when the container
                    # declares no ports (an invented port would be mockware).
                    if "seccompProfile" not in sc:
                        sc["seccompProfile"] = {"type": "RuntimeDefault"}; changed = True
                    ports = c.get("ports") or []
                    port = ports[0].get("containerPort") if ports and isinstance(ports[0], dict) else None
                    if port:
                        if "livenessProbe" not in c:
                            c["livenessProbe"] = {
                                "tcpSocket": {"port": port},
                                "initialDelaySeconds": 15, "periodSeconds": 20,
                            }; changed = True
                        if "readinessProbe" not in c:
                            c["readinessProbe"] = {
                                "tcpSocket": {"port": port},
                                "initialDelaySeconds": 5, "periodSeconds": 10,
                            }; changed = True
                    r = c.setdefault("resources", {})
                    r.setdefault("requests", {})
                    r.setdefault("limits", {})
                    for k, v in RESOURCES["requests"].items():
                        if k not in r["requests"]:
                            r["requests"][k] = v; changed = True
                    for k, v in RESOURCES["limits"].items():
                        if k not in r["limits"]:
                            r["limits"][k] = v; changed = True
        out.append(doc)
    if changed:
        with open(path, "w") as f:
            yaml.safe_dump_all(out, f, default_flow_style=False, sort_keys=False)
        # 2026-12-04 (W38, sprint80 lesson, 2nd occurrence): safe_dump
        # re-quotes dapr.io/enabled to single quotes; server/sprint80.test.ts
        # pins the DOUBLE-quoted form by regex. Restore it post-dump so the
        # script can never re-break the pin. (Test is the contract; the
        # manifest must match it.)
        txt = open(path).read()
        fixed = txt.replace("dapr.io/enabled: 'true'", 'dapr.io/enabled: "true"')
        if fixed != txt:
            with open(path, "w") as f:
                f.write(fixed)
    return changed

if __name__ == "__main__":
    import pathlib
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "k8s")
    n = 0
    # 2026-12-04 (W38): never touch the W34/W35 hardened dirs (k8s/security,
    # k8s/policies, k8s/network-policies) — those are blocking-gated and
    # hand-maintained; rewriting them risks quote/format drift (sprint80
    # lesson) and they are already clean.
    EXCLUDE = ("k8s/security", "k8s/policies", "k8s/network-policies")
    for p in sorted(root.rglob("*.yaml")) + sorted(root.rglob("*.yml")):
        if any(str(p).startswith(ex) for ex in EXCLUDE):
            continue
        try:
            if harden_file(str(p)):
                n += 1; print("hardened:", p)
        except Exception as e:
            print("SKIP (unparseable):", p, e)
    print("files changed:", n)
    # 2026-12-04 (W38): emit the referenced service accounts. Existing SA
    # manifests in the tree are honoured — only missing names are generated.
    existing = set()
    for p in sorted(root.rglob("*.yaml")) + sorted(root.rglob("*.yml")):
        try:
            for doc in yaml.safe_load_all(open(p)):
                if isinstance(doc, dict) and doc.get("kind") == "ServiceAccount":
                    existing.add(doc.get("metadata", {}).get("name"))
        except Exception:
            pass
    missing = sorted(NEEDED_SAS - existing)
    if missing:
        sa_docs = [
            {
                "apiVersion": "v1",
                "kind": "ServiceAccount",
                "metadata": {"name": name, "namespace": "insureportal"},
                "automountServiceAccountToken": False,
            }
            for name in missing
        ]
        out = root / "service-accounts.generated.yaml"
        with open(out, "w") as f:
            f.write("# 2026-12-04 (W38): generated by scripts/security/harden_manifests.py\n")
            f.write("# Named SAs so no workload runs on the default SA (CKV_K8S_35).\n")
            yaml.safe_dump_all(sa_docs, f, default_flow_style=False, sort_keys=False)
        print("service accounts generated:", len(missing), "->", out)
