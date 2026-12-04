import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import LoginPage from "./page";

const replace = vi.fn();
const login = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace, push: vi.fn() }) }));
vi.mock("@/lib/auth", async (orig) => ({ ...(await orig<typeof import("@/lib/auth")>()), useAuth: () => ({ login }) }));

describe("Login page", () => {
  beforeEach(() => {
    replace.mockReset();
    login.mockReset();
  });

  it("validates input before calling the API", async () => {
    render(<LoginPage />);
    await userEvent.type(screen.getByLabelText("Work email"), "not-an-email");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByText("Enter a valid email address")).toBeInTheDocument();
    expect(screen.getByText("Enter your password")).toBeInTheDocument();
    expect(login).not.toHaveBeenCalled();
  });

  it("fills a demo account and signs in", async () => {
    login.mockResolvedValue({ role: "PRODUCTION_PLANNER" });
    render(<LoginPage />);
    await userEvent.click(screen.getByRole("button", { name: /Production planner/ }));
    expect(screen.getByLabelText("Work email")).toHaveValue("planner@supplysphere.test");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(login).toHaveBeenCalledWith("planner@supplysphere.test", "SupplySphere@2026");
    expect(replace).toHaveBeenCalledWith("/");
  });

  it("shows the server's error message on failure", async () => {
    login.mockRejectedValue(new Error("Invalid email or password"));
    render(<LoginPage />);
    await userEvent.type(screen.getByLabelText("Work email"), "x@y.test");
    await userEvent.type(screen.getByLabelText("Password"), "nope");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid email or password");
  });
});
