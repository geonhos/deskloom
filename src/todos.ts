import { invoke } from "@tauri-apps/api/core";

// These types mirror the todo commands in src-tauri/src/todo_commands.rs.

export type Todo = {
  id: string;
  title: string;
  /** `YYYY-MM-DD` */
  due: string | null;
  done: boolean;
  /** The due day has passed and the todo is not done. */
  overdue: boolean;
  /** The due day is after today, so today's list leaves the todo out unless it is done. */
  later: boolean;
};

export type TodoList = { todos: Todo[]; unreadable: number };

export const listTodos = () => invoke<TodoList>("list_todos");

export const addTodo = (title: string, due: string | null) =>
  invoke<Todo>("add_todo", { title, due });

export const editTodo = (id: string, title: string, due: string | null) =>
  invoke<Todo>("edit_todo", { id, title, due });

export const setTodoDone = (id: string, done: boolean) =>
  invoke<Todo>(done ? "complete_todo" : "uncomplete_todo", { id });
