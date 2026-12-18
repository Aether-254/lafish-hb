// Finds a code's Worker by its fingerprint (the API calls
// http://judge/<fingerprint>). Reached only over the API's service binding.
import judges from "./judges.generated.json";

export default {
  fetch(request, env) {
    const fingerprint = new URL(request.url).pathname.slice(1);
    const found = judges.find((judge) => judge.sha256 === fingerprint);
    if (found) return env[found.binding].fetch(request);
    return Response.json({
      error: {
        kind: "load",
        detail: `这个测试站只能跑预先装好的判定器（${judges.map((judge) => judge.name).join("、")}），代码一个字都不能改`,
      },
    });
  },
};
