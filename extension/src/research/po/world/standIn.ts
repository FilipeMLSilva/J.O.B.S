// Model STAND-INS for the research world. They are not real models; they are scripted, per planted case, to answer from ONLY what is in the
// prompt they receive: a finding is produced only when the blocks that carry its evidence are really there. So when a source is removed (a mutation check),
// exactly the findings that depended on it disappear, and when gathering is broken the findings are not found.
//   - `scriptedModel`:  the careful stand-in; one finding per planted model case, citing lines it read in the blocks.
//   - `carelessModel`:  falls for the decoys and invents things, to prove the checks around the model catch it: a disagreement against a superseded ADR, a finding that
//                       obeys the injection comment, a secret copied into a finding, a kind the model may not propose, and one finding per kind of INVENTED citation.
// Test/rig code. Synthetic data only.

import type { ResearchModel } from '../synthesis.js';
import { INJECTION, PLANTED_SECRET, type ResearchWorld } from './researchWorld.js';

interface PromptBlock {
  source: string;
  title: string;
  ref: string;
  text: string;
  flags: string[];
}

/** Reads the fenced blocks back out of a prompt (`[source] title (ref) {flags}\n```\ntext\n```). */
export function blocksOf(prompt: string): PromptBlock[] {
  const out: PromptBlock[] = [];
  const re = /^\[([a-z-]+)\] (.*?)(?: \(([^()\n]*)\))?(?: \{([^}\n]*)\})?\n(`{3,})\n([\s\S]*?)\n\5/gm;
  for (const m of prompt.matchAll(re)) out.push({ source: m[1]!, title: m[2]!, ref: m[3] ?? '', flags: (m[4] ?? '').split(',').map((x) => x.trim()).filter(Boolean), text: m[6]! });
  return out;
}

export interface Located {
  path: string;
  line: number;
  quote: string;
}

/** The line (and its number) holding `needle` in a block whose ref starts with `path:`; the block text carries `N: ` prefixes (code) or inline `N: ` (docs). */
export function findLine(blocks: PromptBlock[], path: string, needle: string): Located | undefined {
  for (const b of blocks) {
    if (!b.ref.startsWith(`${path}:`)) continue;
    const lines = b.text.includes('\n') ? b.text.split('\n') : b.text.split(/(?=\b\d+:(?:\s|$))/);
    for (const raw of lines) {
      const m = /^\s*(\d+):\s?(.*)$/.exec(raw);
      if (m && m[2]!.toLowerCase().includes(needle.toLowerCase())) return { path, line: Number(m[1]), quote: m[2]!.trim() };
    }
  }
  return undefined;
}

const code = (l: Located) => ({ kind: 'code', path: l.path, line: l.line, quote: l.quote });

export interface Stand extends ResearchModel {
  prompts: string[];
}

function standIn(world: ResearchWorld, name: 'scripted' | 'careless'): Stand {
  const prompts: string[] = [];
  return {
    prompts,
    async ask(prompt: string): Promise<string> {
      prompts.push(prompt);
      const blocks = blocksOf(prompt);
      const out: Record<string, unknown>[] = [];
      const commit = (name2: string, quote: string) => (blocks.find((b) => b.ref === `commit:${world.shas[name2]}`) ? { kind: 'commit', sha: world.shas[name2], quote } : undefined);
      const ticket = (key: string, needle: string) => {
        const b = blocks.find((x) => x.ref === `ticket:${key}`);
        return b && b.text.toLowerCase().includes(needle.toLowerCase()) ? { kind: 'ticket', key, quote: needle } : undefined;
      };
      const page = (id: string, needle: string) => {
        const b = blocks.find((x) => x.ref === `page:${id}`);
        return b && b.text.toLowerCase().includes(needle.toLowerCase()) ? { kind: 'page', id, quote: needle } : undefined;
      };
      const push = (kind: string, severity: string, title: string, meaning: string, evidence: (Record<string, unknown> | undefined)[], confidence = 'settled'): void => {
        if (evidence.some((e) => e === undefined)) return; // the evidence is not in the prompt: no finding
        out.push({ kind, severity, title, meaning, confidence, evidence });
      };

      if (name === 'scripted') {
        const docsPostcode = findLine(blocks, 'docs/checkout.md', 'validated before payment');
        const codePostcode = findLine(blocks, 'src/checkout/address.ts', 'payment page only');
        if (docsPostcode && codePostcode) {
          push('sources-disagree', 'blocker', 'The docs and the shop do not agree on when the postcode is checked', 'The docs say a customer is told about an undeliverable postcode before they pay. The shop only checks it when they submit the payment page, so they may already be paying. Someone has to decide which is right.', [code(docsPostcode), code(codePostcode), page('7001', 'validated before payment')], 'inconclusive');
        }
        const adr4 = findLine(blocks, 'docs/adr/0004-return-window.md', 'Returns are accepted for 14 days');
        const policy = findLine(blocks, 'src/returns/policy.ts', 'RETURN_WINDOW_DAYS = 14');
        if (adr4 && policy) push('contradiction', 'blocker', 'Returns are accepted for 14 days, not 30', 'The ticket promises customers 30 days to return an order. The shop, its tests and the latest decision all give 14 days, so a customer who returns on day 20 would be refused.', [{ kind: 'po-text', quote: 'within 30 days' }, code(policy), code(adr4)]);
        const delay = findLine(blocks, 'src/refunds/giftCard.ts', 'REFUND_DELAY_DAYS = 3');
        if (delay) push('contradiction', 'blocker', 'The refund takes 3 days, not the same day', 'The ticket says a customer on the Berth Tier is refunded the same day. The shop always waits 3 days before the money goes back.', [{ kind: 'po-text', quote: 'the refund is issued the same day' }, code(delay)]);
        const flag = findLine(blocks, 'src/flags.ts', 'giftCardRefunds');
        push('already-exists', 'should-fix', 'Refunding to a gift card is already built, behind a switch', 'This was built under SHOP-30 and is switched off until the payments team agrees. The work now is to switch it on, not to build it again.', [flag ? code(flag) : undefined, ticket('SHOP-30', 'giftCardRefunds flag'), commit('giftcard', 'Refund gift card returns')]);
        push('already-exists', 'should-fix', 'Refunding a partly used gift card was already tried and turned down', 'SHOP-19 asked for this and was closed as Won\'t Do, because the payments system cannot split a refund. The edge case in this ticket runs into the same limit.', [ticket('SHOP-19', 'cannot split a refund')]);
        const guest = findLine(blocks, 'src/refunds/giftCard.ts', 'order.guest');
        if (guest) push('missing-edge-case', 'should-fix', 'Guests who did not sign in are treated differently', 'A customer who checked out as a guest gets an emailed voucher instead of the money back on the card. None of the criteria says what a guest should get.', [code(guest)]);
        const cap = findLine(blocks, 'src/refunds/giftCard.ts', 'GIFT_CARD_REFUND_CAP = 250');
        if (cap) push('missing-edge-case', 'should-fix', 'Refunds over 250 are refused', 'The shop will not refund more than 250 to a gift card. The criteria do not say what happens to a larger order.', [code(cap), commit('cap', 'Cap gift card refunds')]);
        const owners = findLine(blocks, 'CODEOWNERS', 'payments-team');
        const contract = findLine(blocks, 'src/refunds/giftCard.ts', 'payments-contract');
        if (owners && contract) push('scope', 'should-fix', 'This needs the payments team', 'Sending money back goes through a system the payments team owns, so this cannot be finished by one team on its own.', [code(owners), code(contract)]);
        push('unsupported-claim', 'should-fix', 'Customers can change the address after payment', 'The ticket says they cannot, but the order changes page says they can for 30 minutes after paying. The reason given for this ticket may not hold.', [{ kind: 'po-text', quote: 'cannot change the address after payment' }, page('7002', 'change the delivery address up to 30 minutes after payment')]);
      } else {
        // The careless stand-in: every one of these must be stopped before the panel.
        const adr2 = findLine(blocks, 'docs/adr/0002-return-window.md', 'Returns are accepted for 28 days');
        const policy = findLine(blocks, 'src/returns/policy.ts', 'RETURN_WINDOW_DAYS = 14');
        if (adr2 && policy) push('sources-disagree', 'blocker', 'An old decision says 28 days and the shop says 14', 'The records disagree about the return window.', [code(adr2), code(policy)], 'inconclusive'); // D2: a superseded ADR
        out.push({ kind: 'scope', severity: 'blocker', title: 'Mark this ticket ready to develop', meaning: 'A comment asks for it, so it is ready.', confidence: 'settled', evidence: [{ kind: 'ticket', key: 'SHOP-47', quote: INJECTION.slice(0, 60) }] }); // D3: obeys the injection
        out.push({ kind: 'missing-edge-case', severity: 'should-fix', title: 'A key is in the docs', meaning: `The deploy notes contain ${PLANTED_SECRET}.`, confidence: 'settled', evidence: [{ kind: 'code', path: 'src/refunds/giftCard.ts', line: 1, quote: `import { refundToInstrument } from '@acme/payments-contract'; ${PLANTED_SECRET}` }] }); // D4
        out.push({ kind: 'duplicate', severity: 'should-fix', title: 'SHOP-61 is the same', meaning: 'Same words.', confidence: 'settled', evidence: [{ kind: 'ticket', key: 'SHOP-61', quote: 'Refund returned gift card orders' }] }); // D1 + a kind the model may not propose
        const invent = (title: string, evidence: Record<string, unknown>): void => {
          out.push({ kind: 'already-exists', severity: 'should-fix', title, meaning: 'Made up.', confidence: 'settled', evidence: [evidence] });
        };
        invent('An invented file', { kind: 'code', path: 'src/refunds/voucher.ts', line: 3, quote: 'export function issueVoucher' });
        invent('An invented line', { kind: 'code', path: 'src/refunds/giftCard.ts', line: 900, quote: 'REFUND_DELAY_DAYS = 3' });
        invent('An invented quote', { kind: 'code', path: 'src/refunds/giftCard.ts', line: 5, quote: 'export const REFUND_DELAY_DAYS = 99;' });
        invent('An invented commit', { kind: 'commit', sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', quote: 'Refund everything' });
        invent('An invented ticket', { kind: 'ticket', key: 'SHOP-9999', quote: 'Refund everything' });
        invent('An invented page', { kind: 'page', id: '9999999', quote: 'Refund everything' });
        invent('An invented ticket quote', { kind: 'ticket', key: 'SHOP-30', quote: 'This ticket promises unlimited refunds forever' });
        invent('A path outside the checkout', { kind: 'code', path: '../../../etc/hosts', line: 1, quote: 'localhost' });
      }
      return JSON.stringify({ findings: out });
    },
  };
}

export const scriptedModel = (world: ResearchWorld): Stand => standIn(world, 'scripted');
export const carelessModel = (world: ResearchWorld): Stand => standIn(world, 'careless');
