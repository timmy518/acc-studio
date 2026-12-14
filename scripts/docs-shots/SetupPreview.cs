// Only the real setup controls are compiled into this preview, with no payloads
// or installation code. Capture them at their logical size, before publishing.
using AccStudio.Setup;
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class SetupPreview
{
    static IEnumerable<string> Texts(Control root)
    {
        foreach (Control c in root.Controls)
        {
            if (!c.Visible) continue;
            if (!string.IsNullOrWhiteSpace(c.Text)) yield return c.Text;
            foreach (string text in Texts(c)) yield return text;
        }
    }

    [STAThread]
    static void Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var form = new Dialog(args[0] == "en", false))
        {
            form.BeginSetup = delegate { throw new InvalidOperationException(); };
            form.OpenApp = delegate { throw new InvalidOperationException(); };
            form.ShowInTaskbar = false;
            form.Opacity = 0;
            form.Shown += delegate {
                if (args[1] == "setup-ready") form.Success();
                var surface = form.Surface;
                using (var image = new Bitmap(surface.Width, surface.Height))
                using (var memory = new MemoryStream())
                {
                    surface.DrawToBitmap(image, surface.ClientRectangle);
                    image.Save(memory, ImageFormat.Png);
                    var output = new {
                        lang = form.English ? "en" : "ko",
                        texts = new List<string>(Texts(surface)),
                        png = Convert.ToBase64String(memory.ToArray())
                    };
                    Console.WriteLine(new JavaScriptSerializer().Serialize(output));
                }
                form.Close();
            };
            Application.Run(form);
        }
    }
}
