// JSON modules type integer tokens as numbers. The lossless reader also returns
// bigint for unsafe integers. A fixture with known Int64 columns can name them.
export type LosslessFixture<Value, IntegerField extends PropertyKey = PropertyKey, Key extends PropertyKey = IntegerField> =
  Value extends number ? Key extends IntegerField ? number | bigint : Value
    : Value extends readonly unknown[] ? { [Index in keyof Value]: LosslessFixture<Value[Index], IntegerField, Key> }
    : Value extends object ? { [Field in keyof Value]: LosslessFixture<Value[Field], IntegerField, Field> }
    : Value;
