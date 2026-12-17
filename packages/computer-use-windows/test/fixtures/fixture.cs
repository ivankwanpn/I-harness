// Minimal own WinForms fixture for the opt-in real read-only smoke test.
// It shows one labeled form and never sends input. WS_EX_NOACTIVATE avoids stealing focus.
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class FixtureProgram
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    private sealed class FixtureForm : Form
    {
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
    public static void Main()
    {
        try { SetProcessDPIAware(); } catch (Exception) { }
        Application.EnableVisualStyles();
        FixtureForm form = new FixtureForm();
        form.Text = "IH Read-Only CUA Fixture";
        form.ClientSize = new Size(360, 210);
        form.StartPosition = FormStartPosition.Manual;
        form.Location = new Point(80, 80);
        form.FormBorderStyle = FormBorderStyle.FixedSingle;
        form.MaximizeBox = false;
        form.MinimizeBox = false;

        Button button = new Button();
        button.Name = "fixtureAction";
        button.Text = "Fixture Action";
        button.Location = new Point(20, 20);
        button.Size = new Size(150, 32);

        TextBox box = new TextBox();
        box.Name = "fixtureInput";
        box.Text = "Fixture Input";
        box.Location = new Point(20, 70);
        box.Size = new Size(200, 24);

        Label label = new Label();
        label.Name = "fixtureLabel";
        label.Text = "Read-only fixture";
        label.Location = new Point(20, 112);
        label.AutoSize = true;

        form.Controls.Add(button);
        form.Controls.Add(box);
        form.Controls.Add(label);
        Application.Run(form);
    }
}
