"""grpc_tls.py — 2026-12-04 (W34, W27 ticket): TLS for Python gRPC services.

All three Python gRPC servers (actuarial analytics, gnn_fraud, kgqa)
previously called add_insecure_port unconditionally — plaintext model/RPC
traffic. This helper loads server TLS credentials from env:

    GRPC_TLS_SERVER_CERT  — path to PEM server certificate chain
    GRPC_TLS_SERVER_KEY   — path to PEM private key
    GRPC_TLS_CLIENT_CA    — optional path to client CA (enables mTLS)

Policy (fail-closed in production):
  - cert+key present          → secure port (mTLS when CA given)
  - absent + APP_ENV=production → RuntimeError (plaintext refused)
  - absent + non-production   → insecure port with a loud warning (dev only)
"""
from __future__ import annotations

import logging
import os

import grpc

logger = logging.getLogger(__name__)


def add_service_port(server: grpc.server, address: str) -> None:
    cert_path = os.environ.get("GRPC_TLS_SERVER_CERT")
    key_path = os.environ.get("GRPC_TLS_SERVER_KEY")
    ca_path = os.environ.get("GRPC_TLS_CLIENT_CA")

    if cert_path and key_path:
        with open(key_path, "rb") as f:
            key = f.read()
        with open(cert_path, "rb") as f:
            cert = f.read()
        client_ca = None
        require_client_auth = False
        if ca_path:
            with open(ca_path, "rb") as f:
                client_ca = f.read()
            require_client_auth = True
        creds = grpc.ssl_server_credentials(
            [(key, cert)],
            root_certificates=client_ca,
            require_client_auth=require_client_auth,
        )
        server.add_secure_port(address, creds)
        logger.info(
            "gRPC TLS enabled on %s (mTLS=%s)", address, require_client_auth
        )
        return

    if os.environ.get("APP_ENV", os.environ.get("NODE_ENV", "development")) == "production":
        raise RuntimeError(
            "grpc_tls: GRPC_TLS_SERVER_CERT/GRPC_TLS_SERVER_KEY are REQUIRED in "
            "production — plaintext gRPC is refused (fail-closed)."
        )

    server.add_insecure_port(address)
    logger.warning(
        "gRPC TLS NOT configured on %s — insecure port (development only; "
        "production refuses to start without GRPC_TLS_SERVER_CERT/KEY)", address
    )
