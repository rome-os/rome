"""Exercise the Pixel 9 Pro Fold emulator in book and tabletop postures. See README.md."""

import re
import unittest

from test_chat_navigation import ChatFixture, adb, screen, tap


class FoldableTest(ChatFixture):
    def test_chat_and_settings_keep_to_their_side_of_the_fold(self):
        width = int(re.search(r"(\d+)x", adb("shell", "wm", "size")).group(1))
        self.assertIn("Open menu", self.chat)
        self.addCleanup(adb, "shell", "cmd", "device_state", "state", "reset")
        adb("shell", "cmd", "device_state", "state", "1")
        book = screen("Chat", "Message", "Local Rome, settings", ready=lambda items: "Open menu" not in items)
        self.assertNotIn("Open menu", book)
        self.assertLessEqual(book["Chat"][0][2], width // 2)
        self.assertGreaterEqual(book["Message"][0][0], width // 2)

        tap(book["Local Rome, settings"][0])
        settings = screen("Close", "Settings")
        self.assertGreaterEqual(settings["Close"][0][0], width // 2)
        tap(settings["Close"][0])
        tap(screen("Message")["Message"][0])
        adb("shell", "input", "text", "Saturday")
        self.addCleanup(adb, "emu", "sensor", "set", "acceleration", "0:9.77:0")
        self.addCleanup(self.clear_test_draft)
        screen("Saturday", "Send")
        adb("emu", "sensor", "set", "acceleration", "9.77:0:0")
        # The former width is the height after rotation.
        tabletop = screen("Chat", "Saturday", "Send", ready=lambda items: items["Chat"][0][1] >= width // 2)
        self.assertGreaterEqual(tabletop["Chat"][0][1], width // 2)
        self.assertLessEqual(tabletop["Send"][0][3], width // 2)
        self.assertIn("mInputShown=true", adb("shell", "dumpsys", "input_method"))

    def clear_test_draft(self):
        screen("Saturday", "Send")
        adb("shell", "input", "keyevent", "KEYCODE_MOVE_END", *(["KEYCODE_DEL"] * len("Saturday")))
        screen("Message")


if __name__ == "__main__":
    unittest.main()
