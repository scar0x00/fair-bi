export type ToastTone = "success" | "error" | "info";

export interface ToastAction {
  label: string;
  onAction: () => void;
}

export type NotifyFn = (msg: string, tone?: ToastTone, action?: ToastAction) => void;

export interface ToastMessage {
  message: string;
  tone: ToastTone;
}

export interface KeyedToastMessage extends ToastMessage {
  id: number;
  action?: ToastAction;
}

export interface ToastAppearance {
  role: "alert" | "status";
  icon: "check" | "alert" | "info";
  containerClassName: string;
  iconClassName: string;
}

const ERROR_MESSAGE_PATTERN =
  /^(?:query error:|error\b[:!]|failed\b|could not\b|invalid\b|unable to\b)|\bfailed\.?$/i;

export function inferToastTone(message: string): ToastTone {
  return ERROR_MESSAGE_PATTERN.test(message.trim()) ? "error" : "success";
}

export function createToast(message: string, tone?: ToastTone): ToastMessage {
  return {
    message,
    tone: tone ?? inferToastTone(message),
  };
}

export function createKeyedToast(
  id: number,
  message: string,
  tone?: ToastTone,
  action?: ToastAction
): KeyedToastMessage {
  const base = createToast(message, tone);
  return action ? { id, ...base, action } : { id, ...base };
}

export function getToastDurationMs(toast: Pick<KeyedToastMessage, "tone" | "action">): number {
  if (toast.action) return 6500;
  return toast.tone === "error" ? 5000 : 3600;
}

export function getToastAppearance(tone: ToastTone): ToastAppearance {
  if (tone === "error") {
    return {
      role: "alert",
      icon: "alert",
      containerClassName: "border-[#F5C2C0] bg-[#FFF5F5] text-[#B42318]",
      iconClassName: "text-[#D92D20]",
    };
  }
  if (tone === "info") {
    return {
      role: "status",
      icon: "info",
      containerClassName: "border-[#E4E8E0] bg-white text-[#111813]",
      iconClassName: "text-[#3B7A57]",
    };
  }
  return {
    role: "status",
    icon: "check",
    containerClassName: "border-[#163300]/15 bg-[#111813] text-white",
    iconClassName: "text-[#9FE870]",
  };
}
