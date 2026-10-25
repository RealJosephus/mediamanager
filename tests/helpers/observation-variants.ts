type VariantKeys<Value> = Value extends object ? keyof Value : never;

/** An absent field of a recorded variant reads as undefined. */
export type ObservationVariants<Value, Keys extends PropertyKey = VariantKeys<Value>> =
  Value extends object ? Value & Partial<Record<Exclude<Keys, keyof Value>, never>> : Value;

export function observationVariants<Value>(value: Value): ObservationVariants<Value> {
  return value as ObservationVariants<Value>;
}
