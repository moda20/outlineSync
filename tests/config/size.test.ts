import { describe, expect, test } from "bun:test";
import { isValidSize, parseSize } from "../../src/config/size";

describe("parseSize", () => {
  const accepted: Array<[string, number]> = [
    ["10m", 10 * 1024 ** 2],
    ["1k", 1024],
    ["2G", 2 * 1024 ** 3],
    ["512", 512],
    ["1M", 1024 ** 2],
    ["1g", 1024 ** 3],
    ["1K", 1024],
    ["9007199254740991", Number.MAX_SAFE_INTEGER],
  ];
  for (const [input, bytes] of accepted) {
    test(`${input} is ${bytes} bytes`, () => {
      expect(parseSize(input)).toBe(bytes);
      expect(isValidSize(input)).toBe(true);
    });
  }

  const rejected = ["10x", "10mb", "1.5m", "", "0", "0k", "-1m", " 10m", "10m ", "m", "1e3", "1 m", "0x10", "１０", "99999999999999999999g", "10mk"];
  for (const input of rejected) {
    test(`${JSON.stringify(input)} is rejected`, () => {
      expect(() => parseSize(input)).toThrow(RangeError);
      expect(isValidSize(input)).toBe(false);
    });
  }

  test("the error never echoes the submitted value", () => {
    let message = "";
    try {
      parseSize("hunter2-hunter2");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain("hunter2");
    expect(message).toContain("10m");
  });
});
