import { useRef } from "react";
import { videoTypes } from "../../../packages/pi-live-chat/protocol";
import { Camera } from "lucide-react";
import { ImageIcon } from "../../shared/ui/Icons";
import { ConversationActionsMenu } from "./ConversationActionsMenu";

const acceptedImages = [
  "image/png,image/jpeg,image/gif,image/webp",
  ...Object.keys(videoTypes),
].join(",");

interface Props {
  contextKey: string;
  disabled: boolean;
  onSelect: (files: Array<File>) => void;
}

export function ImageAttachmentMenu({ contextKey, disabled, onSelect }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);

  function pick(source: "camera" | "library") {
    const picker = input.current;
    if (!picker || disabled) {
      return;
    }
    // Configure the native picker within the user gesture that opens it.
    if (source === "camera") {
      picker.accept = "image/*";
      picker.multiple = false;
      picker.setAttribute("capture", "environment");
    } else {
      picker.accept = acceptedImages;
      picker.multiple = true;
      picker.removeAttribute("capture");
    }
    trigger.current?.focus({ preventScroll: true });
    picker.click();
  }

  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        multiple
        accept={acceptedImages}
        disabled={disabled}
        onChange={({ target }) => {
          const files = Array.from(target.files ?? []);
          target.value = "";
          if (files.length) {
            onSelect(files);
          }
        }}
      />
      <ConversationActionsMenu
        label="Attach images or videos"
        triggerIcon={<ImageIcon />}
        align="start"
        triggerRef={trigger}
        contextKey={contextKey}
        disabled={disabled}
        actions={[
          {
            id: "camera",
            label: "Take a photo",
            icon: <Camera aria-hidden="true" />,
            onSelect: () => pick("camera"),
          },
          {
            id: "library",
            label: "Choose images or videos",
            icon: <ImageIcon />,
            onSelect: () => pick("library"),
          },
        ]}
      />
    </>
  );
}
