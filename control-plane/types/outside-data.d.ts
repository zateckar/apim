/**
 * What comes from outside has no type until something names or checks it (typed-code). The libraries say
 * `any` here, which switches the type checker off for everything the value reaches. Read by
 * `tsconfig.shipped.json` alone: the tests read answers loosely on purpose.
 */
interface JSON {
  parse(text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown): unknown;
}
interface Response {
  json(): Promise<unknown>;
}
interface Request {
  json(): Promise<unknown>;
}
interface ArrayConstructor {
  isArray(value: unknown): value is unknown[];
}
