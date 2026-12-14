import assert from "node:assert/strict";
import {test} from "vitest";
import { disclosure, readAnswers, request } from "@ih-neo/user-questions";

const scope = { sessionId: "S", inputId: "I", startId: "17", callId: "C" };

function questions() {
  return [
    {
      id: "delivery",
      label: " Delivery ",
      question: " Where should the print be delivered? ",
      options: [{ id: "studio", label: " The studio ", description: " Leave it at reception. " }],
    },
    { id: "note", label: "Note", question: "What should the parcel say?" },
  ];
}

const option = { questionId: "delivery", kind: "option", optionId: "studio" };
const note = { questionId: "note", kind: "text", text: "  Bench 7\nRing twice.  " };

function submit(pending, answers) {
  return { requestId: pending.requestId, status: "answered", answers };
}

test("normalizes a detached request and keeps explicit IDs independent of order", () => {
  const input = { questions: questions() };
  const pending = request(input, scope);
  assert.deepEqual(pending.questions, [
    {
      id: "delivery",
      label: "Delivery",
      question: "Where should the print be delivered?",
      options: [{ id: "studio", label: "The studio", description: "Leave it at reception." }],
    },
    { id: "note", label: "Note", question: "What should the parcel say?", options: [] },
  ]);
  assert.deepEqual(request(JSON.parse(JSON.stringify(input)), { ...scope }), pending);
  input.questions[0].options[0].label = "Changed";
  assert.equal(pending.questions[0].options[0].label, "The studio");
  assert.throws(() => { pending.questions[0].options[0].id = "changed"; }, TypeError);
  const reordered = request({ questions: questions().reverse() }, scope);
  assert.deepEqual(reordered.questions.map(question => question.id), ["note", "delivery"]);
  assert.notEqual(reordered.requestId, pending.requestId);
});

test("rejects malformed, oversized and ambiguous batches", () => {
  const [delivery, parcel] = questions();
  for (const invalid of [
    null, { questions: [] }, { questions: Array(6).fill(parcel) },
    { questions: Array(1) }, { questions: [parcel, parcel] },
    { questions: [{ ...parcel, id: "bad id" }] },
    { questions: [{ ...parcel, label: " " }] },
    { questions: [{ ...parcel, question: "x".repeat(1001) }] },
    { questions: [{ ...delivery, options: null }] },
    { questions: [{ ...delivery, options: Array(7).fill(delivery.options[0]) }] },
    { questions: [{ ...delivery, options: [...delivery.options, ...delivery.options] }] },
    { questions: [{ ...delivery, options: [{ ...delivery.options[0], description: "x".repeat(241) }] }] },
  ]) assert.throws(() => request(invalid, scope), TypeError);
  assert.throws(() => request({ questions: [parcel] }, { ...scope, startId: "" }), TypeError);
});

test("binds a reply to all four exact host IDs and the normalized batch contents", () => {
  const pending = request({ questions: questions() }, scope);
  const reply = submit(pending, [note, option]);
  for (const key of Object.keys(scope)) {
    assert.equal(readAnswers(request({ questions: questions() }, { ...scope, [key]: scope[key] + " " }), reply), null);
  }
  const edited = questions();
  edited[0].options[0].description = "Leave it outside.";
  assert.equal(readAnswers(request({ questions: edited }, scope), reply), null);
  assert.deepEqual(readAnswers(pending, JSON.parse(JSON.stringify(reply))), submit(pending, [option, note]));
});

test("preserves selected IDs and custom text even when the text equals an option label", () => {
  const pending = request({ questions: questions() }, scope);
  const custom = { questionId: "delivery", kind: "text", text: "The studio" };
  assert.deepEqual(readAnswers(pending, submit(pending, [note, custom])), submit(pending, [custom, note]));
  assert.deepEqual(readAnswers(pending, submit(pending, [option, note])), submit(pending, [option, note]));
});

test("requires an explicit complete batch without duplicates or ambiguous entries", () => {
  const pending = request({ questions: questions() }, scope);
  assert.equal(readAnswers(pending, undefined), null);
  for (const answers of [
    [], [option], [option, note, note], [option, option], [option, null],
    [{ ...option, optionId: "The studio" }, note],
    [{ ...option, text: "hidden" }, note],
    [option, { ...note, text: "  \n" }],
    [option, { ...note, text: "x".repeat(8001) }],
    [option, { ...note, optionId: "studio" }],
    [option, { questionId: "note", kind: "option", optionId: "studio" }],
    [option, { ...note, questionId: "unknown" }],
  ]) assert.equal(readAnswers(pending, submit(pending, answers)), null);
});

test("dismissed and stopped are explicit and carry no answers", () => {
  const pending = request({ questions: questions() }, scope);
  for (const status of ["dismissed", "stopped"]) {
    const outcome = { requestId: pending.requestId, status };
    assert.deepEqual(readAnswers(pending, outcome), outcome);
    assert.equal(readAnswers(pending, { ...outcome, answers: [] }), null);
    assert.equal(readAnswers(pending, { ...outcome, requestId: "stale" }), null);
  }
  for (const status of ["timeout", "pending", undefined]) {
    assert.equal(readAnswers(pending, { requestId: pending.requestId, status }), null);
  }
});

test("disclosure describes the same batch and choice bounds exposed by the normalizer", () => {
  const tool = JSON.parse(JSON.stringify(disclosure()));
  assert.equal(tool.name, "ask_user_questions");
  const batch = tool.inputSchema.properties.questions;
  const entries = Array.from({ length: batch.maxItems }, (_, index) => ({
    id: "item-" + index,
    label: "Item",
    question: "Which size?",
    options: Array.from({ length: batch.items.properties.options.maxItems }, (_, option) => ({
      id: "size-" + option, label: "Size " + option, description: "A size choice.",
    })),
  }));
  assert.equal(request({ questions: entries }, scope).questions.length, batch.maxItems);
  assert.throws(() => request({ questions: [...entries, entries[0]] }, scope), TypeError);
});
