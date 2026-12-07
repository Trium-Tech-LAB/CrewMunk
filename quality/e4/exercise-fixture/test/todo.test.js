import assert from "node:assert/strict";
import test from "node:test";
import { completeTodo, createTodo } from "../src/todo.js";

test("a new to-do is open", () => {
  assert.deepEqual(createTodo(" Buy milk "), { title: "Buy milk", done: false });
});

test("completing a to-do marks it done", () => {
  assert.equal(completeTodo(createTodo("Write")).done, true);
});
