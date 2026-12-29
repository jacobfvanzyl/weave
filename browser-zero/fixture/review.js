(() => {
  // Recheck in the document executing the effect, even after native URL admission.
  if (window !== window.top || location.href !== "http://127.0.0.1:43841/" ||
      localStorage.getItem("account") !== "Lake" || document.cookie !== "account=Lake") return false;
  const sample = document.querySelector("#sample > input#reviewed[type=checkbox]");
  if (!sample || sample.disabled) return false;
  if (!sample.checked) sample.click();
  return sample.checked === true;
})()
