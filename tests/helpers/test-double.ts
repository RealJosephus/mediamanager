/** Tests temporarily replace selected runtime hooks to exercise failure and cleanup paths. */
export type WritableTestDouble<Owner> = { -readonly [Key in keyof Owner]: Owner[Key] };

type BuiltIn = Date | RegExp | ArrayBufferView | ArrayBuffer | Error | URL | AbortSignal;
type DoubleMethod<Args extends readonly unknown[], Result, Scripted extends boolean> = {
  call(...args: Args): Scripted extends true ? unknown : TestDoubleInput<Result>;
}['call'];

type ObjectDouble<Value, Scripted extends boolean> = {
  [Key in keyof Value]?: TestDoubleInput<Value[Key], Scripted>;
};

// A route harness can return a scripted response from a service method while
// exercising its real request arguments, headers and response serialization.
export type TestDoubleInput<Value, Scripted extends boolean = false> =
  Value extends BuiltIn ? Value :
  Value extends (...args: infer Args) => infer Result ? Value | DoubleMethod<Args, Result, Scripted> :
  Value extends PromiseLike<infer Result> ? PromiseLike<TestDoubleInput<Result, Scripted>> :
  Value extends ReadonlyMap<infer Key, infer Member> ? ReadonlyMap<Key, TestDoubleInput<Member, Scripted>> :
  Value extends ReadonlySet<infer Member> ? ReadonlySet<TestDoubleInput<Member, Scripted>> :
  Value extends readonly unknown[] ? { [K in keyof Value]: TestDoubleInput<Value[K], Scripted> } :
  Value extends object ? Value | ObjectDouble<Value, Scripted>
    | (ObjectDouble<Value, Scripted> & Record<string, unknown>) :
  Value;

/** Inject the subset of a collaborator implemented by a controlled test. */
export function testDouble<Owner extends object>(implementation: TestDoubleInput<Owner>): Owner {
  return implementation as Owner;
}
