try {
  var t = localStorage.getItem("vf:studio-theme");
  if (t === "light" || t === "dark") {
    document.documentElement.setAttribute("data-theme", t);
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute("content", t === "light" ? "#fafafa" : "#08090a");
  }
} catch (e) {}
