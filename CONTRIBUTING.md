<p align="center">
  <img src="https://i.ibb.co/jvt7B2Cy/toolz-glass-icon-dark-bg.png" alt="Toolz Logo" width="80" />
</p>

# Contributing to toolz-ytapi

`toolz-ytapi` is a Node.js microservice providing YouTube signature deciphering and stream format resolution via `youtubei.js` and in-process PO token minting.

---

## ⚖️ Legal & Contributor Agreement (DCO)

1. **Intended Use**: This service is engineered strictly for personal, non-commercial archiving of content that users own or are authorized to download under fair use. Pull requests attempting to bypass DRM or access private/paywalled content will be rejected.
2. **Developer Certificate of Origin (DCO)**: By contributing, you certify that:
   - Your code is your original work or originates from an appropriately licensed open-source project;
   - You submit it under the **GNU General Public License v3.0 (GPL-3.0)** (inherited from `youtubei.js`);
   - No cookies, secrets, or proprietary tokens are committed.
3. Sign-off commits with `git commit -s`.

---

## 🛠️ Development & Testing

```bash
git clone https://github.com/freroxx/toolz-ytapi.git
cd toolz-ytapi
npm install
npm test          # Runs node --test offline mock test suite
npm run build     # esbuild bundle -> api/ytapi.cjs
```

Report security issues confidentially to **frerox.toolz@gmail.com**.
