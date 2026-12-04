"use client";

import React from "react";

interface State {
  hasError: boolean;
  message: string;
}

export class TerminalErrorBoundary extends React.Component<
  { children: React.ReactNode },
  State
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || "Unexpected rendering error",
    };
  }

  componentDidCatch(error: Error) {
    console.error("Terminal UI crash caught:", error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#e4e7ec] text-neutral-900 flex items-center justify-center p-6">
          <div className="max-w-lg w-full rounded-2xl bg-white border border-rose-300 p-6 shadow-sm space-y-3">
            <div className="text-sm font-extrabold text-rose-800">
              Terminal Render Guard Triggered
            </div>
            <p className="text-xs font-mono bg-rose-50 border border-rose-200 rounded-xl p-3 text-rose-950 break-words">
              {this.state.message}
            </p>
            <button
              onClick={() => this.setState({ hasError: false, message: "" })}
              className="h-8 px-4 rounded-xl bg-neutral-900 text-white text-xs font-semibold"
            >
              Retry Render
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
