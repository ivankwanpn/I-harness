// Opt-in own WinForms fixture for IH_CUA_WINDOWS_INPUT_SMOKE=1.
// It explicitly activates itself so a user who enables that smoke can test guarded SendInput.
// It records only its own events to the status file passed as the first argument.
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class InputFixtureProgram
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    private sealed class InputFixtureForm : Form
    {
        private readonly string statusPath;
        private readonly TextBox box;
        private readonly Button button;
        private readonly UTF8Encoding utf8 = new UTF8Encoding(false);

        public InputFixtureForm(string statusPath)
        {
            this.statusPath = statusPath;
            Text = "IH Input CUA Fixture";
            ClientSize = new Size(420, 240);
            StartPosition = FormStartPosition.Manual;
            Location = new Point(100, 100);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            MinimizeBox = false;
            KeyPreview = true;

            button = new Button();
            button.Name = "fixtureAction";
            button.Text = "Input Action";
            button.Location = new Point(20, 20);
            button.Size = new Size(150, 32);
            button.MouseDown += delegate(object sender, MouseEventArgs e) { Record("button-down:" + e.Button.ToString().ToLowerInvariant()); };
            button.MouseUp += delegate(object sender, MouseEventArgs e) { Record("button-up:" + e.Button.ToString().ToLowerInvariant()); };
            button.Click += delegate(object sender, EventArgs e) { Record("click"); };

            box = new TextBox();
            box.Name = "fixtureInput";
            box.Text = "";
            box.Location = new Point(20, 70);
            box.Size = new Size(300, 24);
            box.TextChanged += delegate(object sender, EventArgs e)
            {
                Record("text:" + Convert.ToBase64String(utf8.GetBytes(box.Text)));
            };

            Label label = new Label();
            label.Text = "Own foreground input smoke fixture";
            label.Location = new Point(20, 112);
            label.AutoSize = true;

            Controls.Add(button);
            Controls.Add(box);
            Controls.Add(label);
        }

        private void Record(string line)
        {
            try { File.AppendAllText(statusPath, line + "\n", utf8); }
            catch (Exception) { }
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Activate();
            try { SetForegroundWindow(Handle); } catch (Exception) { }
            box.Focus();
            Point clientScreen = PointToScreen(Point.Empty);
            Record("client-origin:" + (clientScreen.X - Bounds.X).ToString() + ":" + (clientScreen.Y - Bounds.Y).ToString());
            Record("outer:" + Width.ToString() + ":" + Height.ToString());
            Record("shown");
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            string modifiers = (e.Control ? "ctrl," : "") + (e.Shift ? "shift," : "") + (e.Alt ? "alt," : "");
            Record("key:" + e.KeyCode.ToString() + ":" + modifiers);
            base.OnKeyDown(e);
        }
    }

    [STAThread]
    public static void Main(string[] args)
    {
        if (args.Length < 1) return;
        try { SetProcessDPIAware(); } catch (Exception) { }
        Application.EnableVisualStyles();
        Application.Run(new InputFixtureForm(args[0]));
    }
}
