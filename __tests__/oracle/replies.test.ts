import fc from "fast-check";
import P = require("../../public/planner-shared.js");
import {
  failureOr,
  isFailure,
  isRefusal,
  notPlanned,
  passedOn,
  refused
} from "../../src/oracle/replies";

/**
 * What kind of answer a reply is (decided 2026-12-09): 422 is the planner's refusal of the trip
 * alone, which the panel shows as "No route" and offers the lowest-risk route for. Anything the
 * planner did not finish looking at is not planned, never a refusal.
 */

const status = fc.integer({ min: 400, max: 599 });
const reason = fc.string({ minLength: 1 });

describe("a reply's kind", () => {
  test("a refusal is the only 422, and the panel shows it as one", () => {
    fc.assert(
      fc.property(reason, (why) => {
        const r = refused({ reason: why, work: 1 });
        const shown = P.summary(r.status, r.body);
        return isRefusal(r) && r.status === 422 && shown.kind === "fail";
      })
    );
  });

  test("a reply not planned, whatever its status, is no refusal, nor shown or offered as one", () => {
    fc.assert(
      fc.property(status, fc.array(reason, { minLength: 1 }), fc.nat(), (s, errors, work) => {
        const r = notPlanned(s, errors, work);
        const shown = P.summary(r.status, r.body);
        return (
          !isRefusal(r) &&
          (s === 422 ? r.status === 503 : r.status === s) &&
          shown.kind !== "fail" &&
          !shown.text.startsWith("No route") &&
          !P.offersFallback(r.status, { from: [0, 0] })
        );
      })
    );
    expect(notPlanned(503, ["plugin stopped"])).toEqual({
      status: 503,
      body: { errors: ["plugin stopped"] }
    });
    expect(notPlanned(503, ["plugin stopped"], 12)).toEqual({
      status: 503,
      body: { errors: ["plugin stopped"], work: 12 }
    });
  });

  test("a provider's reply passed on is never a refusal, and else as it came", () => {
    fc.assert(
      fc.property(status, (s) => {
        const r = { status: s, body: { errors: ["x"] }, headers: { a: "b" } };
        const on = passedOn(r);
        return !isRefusal(on) && (s === 422 ? on.status === 503 : on === r);
      })
    );
  });

  test("a later step's failure is answered as it is, its refusal lets the earlier answer stand", () => {
    const earlier = { status: 200, body: { route: {}, work: 1 } };
    fc.assert(
      fc.property(fc.integer({ min: 200, max: 599 }), fc.nat(), (s, work) => {
        const later = { status: s, body: { errors: ["x"] } };
        const r = failureOr(later, work, () => earlier);
        const failed = s !== 200 && s !== 422;
        return (
          isFailure(later) === failed &&
          (failed
            ? r.status === s && (r.body as { work?: number }).work === (work > 0 ? work : undefined)
            : r === earlier)
        );
      })
    );
  });
});
