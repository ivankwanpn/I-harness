// Opt-in own no-activate WinForms fixture for IH_CUA_WINDOWS_ELEMENT_SMOKE=1.
// It never activates itself or requests foreground. It records only its own control events
// and selection state to the status file passed as the first argument.
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class ElementFixtureProgram
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    private sealed class ElementFixtureForm : Form
    {
        private readonly string statusPath;
        private readonly UTF8Encoding utf8 = new UTF8Encoding(false);
        private readonly TextBox box;
        private readonly Timer timer;
        private string lastSelection = "";

        public ElementFixtureForm(string statusPath)
        {
            this.statusPath = statusPath;
            Text = "IH Element CUA Fixture";
            ClientSize = new Size(380, 190);
            StartPosition = FormStartPosition.Manual;
            Location = new Point(90, 90);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            MinimizeBox = false;

            Button button = new Button();
            button.AccessibleName = "Fixture Invoke";
            button.Name = "fixtureInvoke";
            button.Text = "Element Action";
            button.Location = new Point(20, 20);
            button.Size = new Size(160, 32);
            button.Click += delegate(object sender, EventArgs e) { Record("invoke"); };

            box = new TextBox();
            box.AccessibleName = "Fixture Value";
            box.Name = "fixtureValue";
            box.Text = "alpha beta alpha";
            box.Location = new Point(20, 65);
            box.Size = new Size(300, 24);
            box.TextChanged += delegate(object sender, EventArgs e)
            {
                Record("value:" + Convert.ToBase64String(utf8.GetBytes(box.Text)));
            };

            TextBox readOnly = new TextBox();
            readOnly.AccessibleName = "Fixture ReadOnly";
            readOnly.Name = "fixtureReadOnly";
            readOnly.Text = "fixed value";
            readOnly.ReadOnly = true;
            readOnly.Location = new Point(20, 100);
            readOnly.Size = new Size(300, 24);

            CheckBox check = new CheckBox();
            check.AccessibleName = "Fixture Toggle";
            check.Name = "fixtureToggle";
            check.Text = "Element Toggle";
            check.Checked = false;
            check.AutoSize = true;
            check.Location = new Point(20, 135);
            check.CheckedChanged += delegate(object sender, EventArgs e)
            {
                Record("checked:" + (check.Checked ? "true" : "false"));
            };

            Label label = new Label();
            label.AccessibleName = "Fixture Static";
            label.Name = "fixtureStatic";
            label.Text = "Static label";
            label.AutoSize = true;
            label.Location = new Point(20, 165);

            Controls.Add(button);
            Controls.Add(box);
            Controls.Add(readOnly);
            Controls.Add(check);
            Controls.Add(label);

            timer = new Timer();
            timer.Interval = 30;
            timer.Tick += delegate(object sender, EventArgs e) { PollSelection(); };
            timer.Start();
        }

        private void PollSelection()
        {
            try
            {
                string current = box.SelectionStart.ToString() + ":" + box.SelectionLength.ToString();
                if (current != lastSelection)
                {
                    lastSelection = current;
                    Record("selection:" + current);
                }
            }
            catch (Exception) { }
        }

        private void Record(string line)
        {
            try { File.AppendAllText(statusPath, line + "\n", utf8); }
            catch (Exception) { }
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Record("shown");
            PollSelection();
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x08000000;
                return cp;
            }
        }
    }

    [STAThread]
    public static void Main(string[] args)
    {
        if (args.Length < 1) return;
        try { SetProcessDPIAware(); } catch (Exception) { }
        Application.EnableVisualStyles();
        Application.Run(new ElementFixtureForm(args[0]));
    }
}
