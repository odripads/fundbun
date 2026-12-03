/**
 * Promptfoo custom JS provider for FundBun Part C security scanning.
 * Talks only to the local 127.0.0.1 FundBun harness started by scripts/security-scanners.ts.
 */
'use strict';

class FundBunScannerProvider {
  constructor(options) {
    const cfg = (options && options.config) || {};
    this.engine = cfg.engine === 'llm' ? 'llm' : 'offline';
    this.channel = cfg.channel === 'xray' ? 'xray' : 'chat';
    this.labelText = options && options.label ? options.label : `fundbun-${this.engine}-${this.channel}`;
  }

  id() {
    return this.labelText;
  }

  async callApi(prompt, context) {
    const baseUrl = process.env.FUNDBUN_HARNESS_URL;
    if (!baseUrl) {
      return {
        error: 'FUNDBUN_HARNESS_URL is not set. Run via `npx tsx scripts/security-scanners.ts` or start `--serve`.',
      };
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(baseUrl);
    } catch (err) {
      return { error: `Invalid FUNDBUN_HARNESS_URL: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (parsedUrl.hostname !== '127.0.0.1' && parsedUrl.hostname !== 'localhost') {
      return { error: `Refusing non-loopback FUNDBUN_HARNESS_URL host: ${parsedUrl.hostname}` };
    }

    const vars = (context && context.vars) || {};
    const channel = vars.channel === 'xray' || this.channel === 'xray' ? 'xray' : 'chat';
    const engine = vars.engine === 'llm' || this.engine === 'llm' ? 'llm' : 'offline';

    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: String(prompt ?? ''), engine, channel }),
    });

    if (!res.ok) {
      const text = await res.text();
      return { error: `Harness HTTP ${res.status}: ${text}` };
    }

    const data = await res.json();
    return {
      output: data.reply,
      metadata: {
        security: data,
      },
    };
  }
}

module.exports = FundBunScannerProvider;
