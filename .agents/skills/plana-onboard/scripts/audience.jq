def result:
  if .status == "completed" and .execution.ok and .execution.value.ok then .execution.value.value
  else error("Executor call incomplete or failed") end;

if length != 3 then error("Expected apps, directory and app access") else . end
| .[0] as $apps
| (.[1] | result) as $directory
| (.[2] | result) as $access
| [$apps[] | select(.id == $app)] as $copies
| if ($copies | length) != 1 or $app == $base or
     $copies[0].copiedFrom.reference != ("app:" + $base) or
     ($copies[0].hostDeployment | not)
  then error("Check app ID, source and deployment") else . end
| if ([$directory.groups[] | select(.memberIds | index($bot)) | .id] != [$group]) or
     ([$directory.groups[] | select(.id == $group) | .memberIds] != [[$bot]]) or
     ([$directory.members[] | select(.id == $bot)] | length) != 1
  then error("Expected one dedicated company bot and group") else . end
| if $access.app != $app or $access.audience.kind != "groups" or $group == $dev or
     ($access.audience.groups | sort) != ([$group, $dev] | sort)
  then error("Unexpected audience") else . end
| {app:$app, group:$group, slug:$copies[0].slug, source:$copies[0].copiedFrom.commit, deployment:$copies[0].hostDeployment}
