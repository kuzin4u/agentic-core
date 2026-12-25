// Подтверждение покупки человеком через магазин (К34; РП72 платформы). Эквайрер ответил CONFIRMATION_REQUIRED — заказ ждёт; агент
// приносит ссылку подтверждения, и авторизация повторяется **с пакетом первой оплаты**: нового реквизита нет. Одна ссылка, один раз,
// ограниченный срок. Действительность ссылки проверяет Платформа, а не магазин.
import type { HttpLike } from "../signing.js";
import { parseJsonBody } from "./json.js";
import { acquirerMetadata, parsePaymentPackage, type PaymentPackage } from "./package.js";
import { checkedMoney, checkedClaim, type AuthorizationTask, type MerchantPaymentCode, type MerchantPaymentResult, type PayableOrder } from "./payment.js";
import type { MerchantAgentVerifier } from "./verifier.js";

/** Что магазин хранит о заказе после CONFIRMATION_REQUIRED; составляет `holdPayment`. */
export interface HeldPayment {
  /** Пакет первой оплаты. В нём реквизит: не писать в журнал и в ответы, после решения стереть. */
  readonly package?: PaymentPackage | null;
  /** Деньги, которые подтверждает человек: заказ, подорожавший за время ожидания, по этой ссылке не оплачивается. */
  readonly amount: number;
  readonly currency: string;
  /** До какого мгновения заказ ждёт, мс Unix. Ровно в это мгновение — уже не ждёт. */
  readonly expires_at_ms: number;
  /** Ссылка, взятая в работу; `null` — ещё никакой. */
  readonly applied_ref: string | null;
  /** `WAITING` — ждёт ссылку; `PAYING` — авторизация с ней идёт или её исход неизвестен; `SETTLED` — решение получено. */
  readonly state: "WAITING" | "PAYING" | "SETTLED";
}

export interface ConfirmableOrder extends PayableOrder {
  /** Нет — заказ подтверждения не ждал. */
  readonly held?: HeldPayment | null;
}

export interface ConfirmationPorts<O extends ConfirmableOrder> {
  find(): Promise<O | undefined>;
  /**
   * Взять ждущий заказ в оплату со ссылкой **одной командой хранилища**: он ждёт, ссылки ещё не было, срок не вышел, сумма прежняя.
   * Записать ссылку той же командой. Освобождать — по правилу `PaymentPorts.claim`, только если задание точно не ушло: вернуть и
   * ожидание, и пустую ссылку, срок — прежний.
   */
  claim(order: O, confirmation_ref: string): Promise<boolean>;
  /** Часы, мс Unix. */
  now?(): number;
}

export type MerchantConfirmationResult<O extends ConfirmableOrder> =
  | MerchantPaymentResult<O>
  /** Эта ссылка уже дала решение: ответьте агенту нынешним заказом. Прошлый ответ мог потеряться. `held` вынут: в нём реквизит. */
  | { readonly kind: "settled"; readonly order: Omit<O, "held"> };

/** Предел ссылки подтверждения в сообщении процессинга (ПИ-1 платформы). */
const REF_MAX = 32;

const refused = (code: MerchantPaymentCode): { readonly kind: "refused"; readonly code: MerchantPaymentCode } => ({ kind: "refused", code });

/** Запись об ожидании — сразу после CONFIRMATION_REQUIRED на **первую** оплату. На повтор со ссылкой это уже отказ: ждать нечего. */
export function holdPayment(task: AuthorizationTask, expires_at_ms: number): HeldPayment {
  if (task.confirmation_ref !== undefined) throw new Error("второй раз заказ подтверждения не ждёт");
  if (!Number.isSafeInteger(expires_at_ms)) throw new RangeError("expires_at_ms — целое число миллисекунд Unix");
  return { package: task.package, amount: task.amount, currency: task.currency, expires_at_ms, applied_ref: null, state: "WAITING" };
}

/** Сохранённый пакет — от этого заказа? Проверяется до захвата: негодная запись не должна занять заказ навсегда. */
function storedPackage(order: ConfirmableOrder, held: HeldPayment): PaymentPackage {
  const pkg = parsePaymentPackage(held.package);
  if (!pkg || pkg.order_ref !== order.order_ref || pkg.cart_mandate_id !== order.cart_mandate_id || pkg.aoi.agent_code !== order.agent_code) {
    throw new Error("сохранённый пакет оплаты стёрт, испорчен или не от этого заказа");
  }
  return pkg;
}

/** Принять ссылку подтверждения: тело — `{"confirmation_ref": "…"}`. Отказы и исключения — как у `acceptPayment`. */
export async function acceptConfirmation<O extends ConfirmableOrder>(
  verifier: Pick<MerchantAgentVerifier, "verify">, req: HttpLike, ports: ConfirmationPorts<O>,
): Promise<MerchantConfirmationResult<O>> {
  const who = await verifier.verify(req);
  if (who.kind === "unsigned") return refused("AGENT_UNIDENTIFIED");
  if (who.kind === "refused") return who;
  const order = await ports.find();
  if (!order || order.agent_code !== who.agentCode) return refused("ORDER_NOT_FOUND");
  const body = parseJsonBody(req.body);
  const ref = typeof body === "object" && body !== null && Object.hasOwn(body, "confirmation_ref") ? (body as { confirmation_ref: unknown }).confirmation_ref : undefined;
  if (typeof ref !== "string" || ref === "" || ref.length > REF_MAX) return refused("PACKAGE_INVALID");
  const held = order.held;
  if (!held) return refused("ORDER_NOT_PAYABLE");
  if (held.state === "SETTLED" && held.applied_ref === ref) {
    const { held: _held, ...rest } = order;
    return { kind: "settled", order: rest };
  }
  const now = (ports.now ?? Date.now)();
  // `!(… < …)`: негодный срок в записи — «вышел», а не «ждёт вечно».
  if (held.state !== "WAITING" || held.applied_ref !== null || !(now < held.expires_at_ms)) return refused("ORDER_NOT_PAYABLE");
  // Строка из базы вместо числа молча отказывала бы в каждом подтверждении.
  if (!Number.isSafeInteger(held.amount)) throw new RangeError("сумма ожидания — целое число минимальных единиц");
  if (held.amount !== order.amount || held.currency !== order.currency) return refused("ORDER_NOT_PAYABLE");
  const pkg = storedPackage(order, held);
  const money = checkedMoney(order);
  if (!checkedClaim(await ports.claim(order, ref))) return refused("ORDER_NOT_PAYABLE");
  return {
    kind: "authorize", order, agentCode: who.agentCode,
    task: { ...money, package: pkg, confirmation_ref: ref },
    metadata: acquirerMetadata(pkg),
  };
}
