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
            ps = pod_spec(doc)
            if ps is not None:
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
    return changed

if __name__ == "__main__":
    import pathlib
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "k8s")
    n = 0
    for p in sorted(root.rglob("*.yaml")) + sorted(root.rglob("*.yml")):
        try:
            if harden_file(str(p)):
                n += 1; print("hardened:", p)
        except Exception as e:
            print("SKIP (unparseable):", p, e)
    print("files changed:", n)
