// A minimal to-do list.
export function createTodo(title) {
  if (typeof title !== "string" || title.trim() === "") throw new TypeError("title required");
  return { title: title.trim(), done: false };
}

export function completeTodo(todo) {
  return { ...todo, done: true };
}
