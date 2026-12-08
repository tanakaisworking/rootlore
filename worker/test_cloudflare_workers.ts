// テスト（Node）用の cloudflare:workers の代わり（vitest.config.ts）。workers-oauth-provider が読み込むものだけ
export class WorkerEntrypoint<Env = unknown> {
  constructor(
    readonly ctx: ExecutionContext,
    readonly env: Env,
  ) {}
}
