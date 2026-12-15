package dev.emuly;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Point;
import android.graphics.Rect;
import android.graphics.Region;
import android.os.HandlerThread;
import android.os.Looper;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.io.BufferedReader;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * Reads the elements on the phone screen for phone/runner/ui-session.mjs. `adb shell app_process` starts
 * it, as for scrcpy. It is not an app, and it opens no port and no socket: requests come on stdin and
 * answers go to stdout, so only the adb connection that started it can use it.
 *
 * It does not wait for a still screen, and stays connected to UiAutomation between reads. `uiautomator
 * dump` starts and waits each time, which takes about 2 s. Android lets one tool connect at a time, so
 * this one disconnects after IDLE_MS with no request, and connects again at the next one. It stops when
 * stdin closes.
 *
 * Request: one line with an id. Answer: "ok <id> <width> <height> <bytes>\n" and then that many bytes of
 * XML, with the attributes of `uiautomator dump`. An open Android keyboard comes last: <keyboard bounds>
 * with the area that it covers, and its keys inside. Or "error <id> <text>\n"; the text is "busy" when another tool is connected. Build: build.sh.
 */
public final class UiReader {
  private static final long IDLE_MS = 300;
  private static final String END = "";
  private static final int MAX_DEPTH = 100;
  private static final int MAX_NODES = 5000;
  private static Object connection;
  private int count;

  public static void main(String[] args) throws Exception {
    // Only answers go to stdout. A library that prints must not break them.
    OutputStream out = new FileOutputStream(FileDescriptor.out);
    System.setOut(System.err);
    if (Looper.getMainLooper() == null) Looper.prepareMainLooper();
    HandlerThread thread = new HandlerThread("emuly-ui");
    thread.start();
    BlockingQueue<String> requests = new LinkedBlockingQueue<>();
    Thread input = new Thread(() -> listen(requests));
    input.setDaemon(true);
    input.start();
    UiAutomation automation = null;
    try {
      out.write("ready\n".getBytes(StandardCharsets.UTF_8));
      for (;;) {
        String id = automation == null ? requests.take() : requests.poll(IDLE_MS, TimeUnit.MILLISECONDS);
        if (END.equals(id)) break;
        if (id == null) {
          disconnect(automation);
          automation = null;
          continue;
        }
        try {
          if (automation == null) automation = connect(thread.getLooper());
          Display display = display();
          Point size = new Point();
          display.getRealSize(size);
          byte[] xml = new UiReader().dump(automation, display.getRotation()).getBytes(StandardCharsets.UTF_8);
          out.write(("ok " + id + " " + size.x + " " + size.y + " " + xml.length + "\n").getBytes(StandardCharsets.UTF_8));
          out.write(xml);
        } catch (Exception error) {
          // The class name only: a message can hold text from the screen.
          String text = automation == null ? "busy" : error.getClass().getSimpleName();
          out.write(("error " + id + " " + text + "\n").getBytes(StandardCharsets.UTF_8));
        }
      }
    } finally {
      if (automation != null) disconnect(automation);
      System.exit(0);
    }
  }

  private static void listen(BlockingQueue<String> requests) {
    try {
      BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
      for (String line; (line = in.readLine()) != null; ) if (!line.isEmpty()) requests.add(line);
    } catch (IOException closed) {
      // The same as the end of stdin.
    }
    requests.add(END);
  }

  /**
   * Android sets the rotation back to its value at connect time. That would undo a rotation that an app
   * or the user made since then, so save the rotation of this moment first.
   */
  private static void disconnect(UiAutomation automation) throws Exception {
    try {
      // The store keeps its old value when the rotation is free, so clear it: -1 is "not locked".
      Field saved = connection.getClass().getDeclaredField("mInitialFrozenRotation");
      saved.setAccessible(true);
      saved.setInt(connection, -1);
      Method store = connection.getClass().getDeclaredMethod("storeRotationStateLocked");
      store.setAccessible(true);
      store.invoke(connection);
    } catch (ReflectiveOperationException changed) {
      System.err.println("UiReader: cannot save the rotation");
    }
    UiAutomation.class.getMethod("disconnect").invoke(automation);
  }

  /** The same hidden calls as Android's own uiautomator command (UiAutomationShellWrapper). */
  private static UiAutomation connect(Looper looper) throws Exception {
    connection = Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance();
    UiAutomation automation = UiAutomation.class
        .getConstructor(Looper.class, Class.forName("android.app.IUiAutomationConnection")).newInstance(looper, connection);
    UiAutomation.class.getMethod("connect").invoke(automation);
    AccessibilityServiceInfo info = automation.getServiceInfo();
    info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS; // For the keyboard.
    automation.setServiceInfo(info);
    return automation;
  }

  private static Display display() throws Exception {
    Class<?> manager = Class.forName("android.hardware.display.DisplayManagerGlobal");
    return (Display) manager.getMethod("getRealDisplay", int.class).invoke(manager.getMethod("getInstance").invoke(null), 0);
  }

  private String dump(UiAutomation automation, int rotation) {
    automation.clearCache(); // Else a node can be older than the screen.
    AccessibilityNodeInfo root = automation.getRootInActiveWindow();
    if (root == null) throw new IllegalStateException();
    StringBuilder xml = new StringBuilder(64 * 1024).append("<hierarchy rotation=\"").append(rotation).append("\">");
    write(xml, root, 0);
    for (AccessibilityWindowInfo window : automation.getWindows()) {
      if (window.getType() != AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue;
      Region region = new Region();
      window.getRegionInScreen(region);
      if (region.isEmpty()) continue;
      xml.append("<keyboard");
      attribute(xml, "bounds", text(region.getBounds()));
      xml.append('>');
      AccessibilityNodeInfo keys = window.getRoot();
      if (keys != null) write(xml, keys, 0);
      xml.append("</keyboard>");
    }
    return xml.append("</hierarchy>").toString();
  }

  private void write(StringBuilder xml, AccessibilityNodeInfo node, int depth) {
    if (++count > MAX_NODES || depth > MAX_DEPTH) return;
    Rect bounds = new Rect();
    node.getBoundsInScreen(bounds);
    boolean password = node.isPassword();
    xml.append("<node");
    // Password text does not leave the phone.
    attribute(xml, "text", password ? "" : node.getText());
    attribute(xml, "resource-id", node.getViewIdResourceName());
    attribute(xml, "class", node.getClassName());
    attribute(xml, "package", node.getPackageName());
    attribute(xml, "content-desc", node.getContentDescription());
    flag(xml, "checkable", node.isCheckable());
    flag(xml, "checked", node.isChecked());
    flag(xml, "clickable", node.isClickable());
    flag(xml, "enabled", node.isEnabled());
    flag(xml, "focused", node.isFocused());
    flag(xml, "scrollable", node.isScrollable());
    flag(xml, "long-clickable", node.isLongClickable());
    flag(xml, "password", password);
    flag(xml, "selected", node.isSelected());
    attribute(xml, "bounds", text(bounds));
    xml.append('>');
    for (int i = 0; i < node.getChildCount(); i++) {
      AccessibilityNodeInfo child = node.getChild(i);
      if (child != null && child.isVisibleToUser()) write(xml, child, depth + 1);
    }
    xml.append("</node>");
  }

  private static String text(Rect box) {
    return "[" + box.left + "," + box.top + "][" + box.right + "," + box.bottom + "]";
  }

  private static void flag(StringBuilder xml, String name, boolean value) {
    xml.append(' ').append(name).append("=\"").append(value).append('"');
  }

  private static void attribute(StringBuilder xml, String name, CharSequence value) {
    xml.append(' ').append(name).append("=\"");
    for (int i = 0; value != null && i < value.length(); i++) {
      char c = value.charAt(i);
      if (c == '&') xml.append("&amp;");
      else if (c == '<') xml.append("&lt;");
      else if (c == '>') xml.append("&gt;");
      else if (c == '"') xml.append("&quot;");
      else if (c == '\n' || c == '\r' || c == '\t') xml.append("&#").append((int) c).append(';');
      else if (c >= ' ') xml.append(c);
    }
    xml.append('"');
  }
}
