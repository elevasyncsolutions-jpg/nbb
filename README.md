# Solana Dream Engine V11 — Admin Agent

Railway backend + web admin dashboard. It has three brains: DexScreener discovery, Meteora pool discovery, and smart-wallet swap intelligence.

## Important
- Phantom/browser wallet is for manual viewing and payout address convenience only.
- Real auto trades require `SERVER_WALLET_SECRET_KEY_BASE58` for a tiny hot wallet.
- Keep `DRY_RUN=true` until status, Telegram, scans, and wallet polling are clean.
- Public Solana RPC will rate-limit wallet polling. For serious use, set `SOLANA_RPC_URL` to a dedicated RPC provider.

## Run on Railway
Upload files to GitHub, deploy on Railway, add variables from `.env.example`, then generate Railway domain.

Login password default: `Flowwwww1234`.
