rex.set("resume.trust.omp", {
  command = { "/opt/homebrew/bin/omp", "--restore", rex.match.under("/Users/rui/.omp/agent/sessions") },
})
