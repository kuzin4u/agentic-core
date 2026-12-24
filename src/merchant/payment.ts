// Приём агентской оплаты одним вызовом (К33, задача Э3): от обращения агента до готового задания эквайреру. Порядок проверок:
// кто обратился, его ли заказ, можно ли платить, что в пакете, захват заказа. Заказы хранит магазин.
import { isCurrencyCode } from "../money.js";
import type { HttpLike } from "../signing.js";
import { acquirerMetadata, decodePaymentPackage, type AcquirerMetadata, type PaymentPackage } from "./package.js";
import type { MerchantAgentVerifier, MerchantPackageCode } from "./verifier.js";

/** Заказ из записей магазина. Сумма и валюта — только отсюда: в пакете агента их нет (инвариант 5 платформы). */
export interface PayableOrder {
  readonly order_ref: string;
  /** Агент, оформивший заказ. */
  readonly agent_code: string;
  /** Мандат корзины, с которым заказ оформлен. */
  readonly cart_mandate_id: string;
  /** Целое число минимальных единиц, больше нуля. */
  readonly amount: number;
  readonly currency: string;
}

export interface PaymentPorts<O extends PayableOrder> {
  /** Заказ, к которому обратились (номер — из адреса запроса); нет такого — `undefined`. */
  find(): Promise<O | undefined>;
  /** Ждёт ли заказ оплаты. Необязательно: тогда об уже оплаченном заказе агент узнает раньше, чем о негодном пакете. Решает `claim`. */
  payable?(order: O): boolean;
  /**
   * Взять заказ в оплату **одной командой хранилища** — с тем же статусом **и той же суммой**, что прочитал `find`. `true` — был
   * свободен и теперь занят, `false` — нет. Чтение, а потом запись пропустят два одновременных обращения, и клиент заплатит дважды.
   *
   * Освобождать заказ можно, только если задание точно не ушло или эквайрер подтвердил, что операции нет. Ответ эквайрера
   * потерялся — заказ остаётся занятым до сверки: иначе следующий пакет спишет деньги второй раз.
   */
  claim(order: O): Promise<boolean>;
}

export type MerchantPaymentCode = MerchantPackageCode | "AGENT_UNIDENTIFIED" | "ORDER_NOT_FOUND" | "ORDER_NOT_PAYABLE" | "PACKAGE_MISMATCH";

/** Что магазин передаёт эквайреру: инструмент и признак — из пакета, деньги — из заказа. */
export interface AuthorizationTask {
  readonly order_ref: string;
  readonly amount: number;
  readonly currency: string;
  readonly package: PaymentPackage;
  /** Только у повтора после подтверждения человеком (`acceptConfirmation`): передаётся эквайреру как есть. */
  readonly confirmation_ref?: string;
}

export type MerchantPaymentResult<O extends PayableOrder> =
  | {
      readonly kind: "authorize";
      readonly order: O;
      readonly agentCode: string;
      readonly task: AuthorizationTask;
      /** Для сверки через эквайрера (MERCHANT-API § 7). */
      readonly metadata: AcquirerMetadata;
    }
  | { readonly kind: "refused"; readonly code: MerchantPaymentCode };

const refused = (code: MerchantPaymentCode): { readonly kind: "refused"; readonly code: MerchantPaymentCode } => ({ kind: "refused", code });

/** Деньги — какими их прочитали: `claim` может изменить сам объект заказа. Негодные — ошибка магазина, а не агента. */
export function checkedMoney({ order_ref, amount, currency }: PayableOrder): Pick<PayableOrder, "order_ref" | "amount" | "currency"> {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new RangeError("сумма заказа — целое число минимальных единиц больше нуля");
  if (!isCurrencyCode(currency)) throw new RangeError("валюта заказа — код ISO 4217");
  return { order_ref, amount, currency };
}

/** Число строк вместо `true` означало бы: заказ занят, а оплаты нет и не будет. */
export function checkedClaim(claimed: unknown): boolean {
  if (typeof claimed !== "boolean") throw new TypeError("claim отвечает true или false");
  return claimed;
}

/**
 * Принять пакет оплаты. `authorize` — заказ уже занят; на один заказ задание выдаётся **не больше одного раза**. Чужой заказ неотличим
 * от несуществующего: магазин не раскрывает, что он есть. Исключения портов и набора ГОСТ уходят вызывающему: ответьте 503.
 */
export async function acceptPayment<O extends PayableOrder>(
  verifier: Pick<MerchantAgentVerifier, "verify">, req: HttpLike, ports: PaymentPorts<O>,
): Promise<MerchantPaymentResult<O>> {
  const who = await verifier.verify(req);
  if (who.kind === "unsigned") return refused("AGENT_UNIDENTIFIED");
  if (who.kind === "refused") return who;
  const order = await ports.find();
  if (!order || order.agent_code !== who.agentCode) return refused("ORDER_NOT_FOUND");
  const payable: unknown = ports.payable ? ports.payable(order) : true;
  // Обещание вместо ответа молча отказывало бы в каждой оплате.
  if (typeof payable !== "boolean") throw new TypeError("payable отвечает true или false");
  if (!payable) return refused("ORDER_NOT_PAYABLE");
  const pkg = decodePaymentPackage(req.body);
  if (!pkg) return refused("PACKAGE_INVALID");
  if (pkg.aoi.agent_code !== who.agentCode) return refused("PACKAGE_AGENT_MISMATCH");
  if (pkg.order_ref !== order.order_ref || pkg.cart_mandate_id !== order.cart_mandate_id) return refused("PACKAGE_MISMATCH");
  const money = checkedMoney(order);
  // Последним: негодный пакет не должен занимать заказ.
  if (!checkedClaim(await ports.claim(order))) return refused("ORDER_NOT_PAYABLE");
  return {
    kind: "authorize", order, agentCode: who.agentCode,
    task: { ...money, package: pkg },
    metadata: acquirerMetadata(pkg),
  };
}

const HTTP: Readonly<Record<MerchantPaymentCode, number>> = Object.freeze({
  AGENT_UNIDENTIFIED: 403,
  KEY_UNKNOWN: 401,
  AGENT_MISMATCH: 401,
  KEY_EXPIRED: 401,
  SIGNATURE_INVALID: 401,
  KEYS_UNAVAILABLE: 503,
  ORDER_NOT_FOUND: 404,
  ORDER_NOT_PAYABLE: 409,
  PACKAGE_INVALID: 422,
  PACKAGE_AGENT_MISMATCH: 409,
  PACKAGE_MISMATCH: 409,
});

/** Ответ агенту на отказ: статус и тело `{code}`, как у витрин платформы. Недоступный каталог наружу — `UPSTREAM_UNAVAILABLE`. */
export function refusalReply(code: MerchantPaymentCode): { readonly status: number; readonly body: { readonly code: string } } {
  return { status: HTTP[code], body: { code: code === "KEYS_UNAVAILABLE" ? "UPSTREAM_UNAVAILABLE" : code } };
}
