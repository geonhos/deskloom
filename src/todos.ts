import { invoke } from "@tauri-apps/api/core";

// These types mirror the todo commands in src-tauri/src/todo_commands.rs.

export type Todo = {
  id: string;
  /** Opaque. A delete succeeds only while the file still has it. */
  revision: string;
  title: string;
  /** `YYYY-MM-DD` */
  due: string | null;
  done: boolean;
  /** The due day has passed and the todo is not done. */
  overdue: boolean;
  /** The due day is after today. */
  later: boolean;
};

/** Today's todos, then those due later. */
export type TodoList = { todos: Todo[]; unreadable: number };

export const listTodos = () => invoke<TodoList>("list_todos");

/** Adds a todo unless one with this title and day is there. Resolves to whether it was added. */
export const addTodoOnce = (title: string, due: string | null) =>
  invoke<boolean>("add_todo_once", { title, due });

export const addTodo = (title: string, due: string | null) =>
  invoke<Todo>("add_todo", { title, due });

export const editTodo = (id: string, title: string, due: string | null) =>
  invoke<Todo>("edit_todo", { id, title, due });

export const setTodoDone = (id: string, done: boolean) =>
  invoke<Todo>(done ? "complete_todo" : "uncomplete_todo", { id });

/** Moves the todo to the app's trash. Resolves to the revision it has there. */
export const deleteTodo = (id: string, revision: string) =>
  invoke<string>("delete_todo", { id, revision });

/** Takes the revision in the trash. */
export const restoreTodo = (revision: string) => invoke<Todo>("restore_todo", { revision });

/** Moves one todo from the app's trash to the trash of the Mac. An iPhone deletes it. */
export const discardTodo = (revision: string) => invoke<null>("discard_todo", { revision });
