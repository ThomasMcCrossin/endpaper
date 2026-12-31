import { isProvince, PROVINCES, type Province } from "@endpaper/domain";
import type { Messages } from "./i18n/en.ts";
import type { Fulfilment } from "./pricing.ts";
import type { StoreProfile } from "./types.ts";

export type FieldName = "name" | "email" | "phone" | "street" | "city" | "province" | "postal_code";

export interface CheckoutValues {
  name: string;
  email: string;
  phone: string;
  street: string;
  city: string;
  province: Province;
  postal_code: string;
  fulfilment: Fulfilment;
}

export type Errors = Partial<Record<FieldName, keyof Messages & `error${string}`>>;

/**
 * No looser than the email message contract, or an order is taken that can never be emailed; each
 * domain label also keeps the HTML spec's limits. The checkout form is novalidate, so this is the only check.
 */
const EMAIL = /^(?!\.)(?!.*\.\.)[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;
const POSTAL = /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z] ?\d[ABCEGHJ-NPRSTV-Z]\d$/i;

export function provinceOr(value: string | null | undefined, store: StoreProfile): Province {
  const code = (value ?? "").toUpperCase();
  return isProvince(code) ? code : store.address.province;
}

export function fulfilmentOr(value: string | null | undefined, store: StoreProfile): Fulfilment {
  return value === "shipping" && store.features.shipping ? "shipping" : "pickup";
}

export function readCheckout(
  form: URLSearchParams,
  store: StoreProfile,
): { values: CheckoutValues; errors: Errors } {
  const field = (name: string) => (form.get(name) ?? "").trim();
  const values: CheckoutValues = {
    name: field("name"),
    email: field("email"),
    phone: field("phone"),
    street: field("street"),
    city: field("city"),
    province: provinceOr(field("province"), store),
    postal_code: field("postal_code").toUpperCase(),
    fulfilment: fulfilmentOr(field("fulfilment"), store),
  };
  const errors: Errors = {};
  if (values.name === "" || values.name.length > 120) errors.name = "errorName";
  if (values.email.length > 254 || !EMAIL.test(values.email)) {
    errors.email = "errorEmail";
  }
  if (values.phone !== "" && !/^(?=(?:\D*\d){7})[\d\s()+.-]{7,30}$/.test(values.phone)) {
    errors.phone = "errorPhone";
  }
  if (values.fulfilment === "shipping") {
    if (values.street === "" || values.street.length > 200) errors.street = "errorStreet";
    if (values.city === "" || values.city.length > 100) errors.city = "errorCity";
    if (!(PROVINCES as readonly string[]).includes(field("province").toUpperCase())) errors.province = "errorProvince";
    if (!POSTAL.test(values.postal_code)) errors.postal_code = "errorPostal";
    else values.postal_code = values.postal_code.replace(/^(.{3}) ?/, "$1 ");
  }
  return { values, errors };
}
