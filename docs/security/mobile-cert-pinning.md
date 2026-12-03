# Mobile Certificate Pinning (W35-P2 #30)

Public apps (member PWA wrapper, agent app) pin the API origin's leaf +
backup intermediate to stop hostile-network MITM (public Wi-Fi at markets
and motor parks is the default network for our customers).

- **Pins**: current leaf SPKI sha256 + LetsEncrypt ISRG Root X1 backup pin.
  Two pins minimum so a cert rotation never bricks the app.
- **React Native**: `react-native-ssl-pinning` for the fetch layer; pinning
  failure must fail-closed (no fallback to unpinned) with an `ssl.pin_failure`
  telemetry event.
- **Rotation drill**: quarterly; new pin ships one release BEFORE the cert
  rotates. cert-manager renews at 30d remaining (k8s/security/cert-manager.yaml),
  so the pin window is never inside the renewal window.
- **Web PWA**: relies on browser CT + HSTS preload (pins are not deployable
  on the open web); document honestly rather than pretending otherwise.
