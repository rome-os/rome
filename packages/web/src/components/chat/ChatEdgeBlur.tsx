import { ProgressiveBlur } from "@/components/ui/progressive-blur";
import { cn } from "@/lib/utils";

export function ChatEdgeBlur({ className }: { className?: string }) {
  return (
    <ProgressiveBlur
      direction="top"
      tint="color-mix(in srgb, var(--chat-canvas) 92%, transparent)"
      className={cn("-z-10", className)}
    />
  );
}
