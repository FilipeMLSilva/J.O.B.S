// The GraphQL documents J.O.B.S sends. One home, so the in-process client AND the `gh api graphql` allow-list name the same text.

// One query per repo. Comments are read `last: 50` and filtered to the signed-in user on this side (GraphQL cannot filter by author).
export const OPEN_PRS_QUERY = `query($owner:String!,$name:String!,$after:String){
  viewer{login}
  repository(owner:$owner,name:$name){
    pullRequests(states:OPEN,first:50,after:$after,orderBy:{field:CREATED_AT,direction:DESC}){
      pageInfo{hasNextPage endCursor}
      nodes{
        id number title url createdAt isDraft headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision bodyText
        baseRef{branchProtectionRule{requiredStatusCheckContexts}}
        author{login}
        labels(first:20){nodes{name}}
        reviewRequests(first:20){nodes{requestedReviewer{__typename ... on User{login} ... on Team{name}}}}
        latestReviews(first:20){nodes{author{login} state submittedAt}}
        latestOpinionatedReviews(first:20){nodes{author{login} state submittedAt commit{oid}}}
        reviews(last:50){nodes{author{__typename login} state submittedAt}}
        comments(last:50){totalCount nodes{author{__typename login} createdAt}}
        reviewThreads(first:100){totalCount pageInfo{hasNextPage endCursor} nodes{isResolved}}
        recentCommits:commits(last:10){nodes{commit{committedDate parents(first:2){totalCount nodes{oid}}}}}
        commits(last:1){nodes{commit{committedDate statusCheckRollup{state contexts(first:50){nodes{__typename ... on CheckRun{name status conclusion startedAt} ... on StatusContext{context state}}}}}}}
      }
    }
  }
}`;

/** The rest of a pull request's review threads, when it has more than the first page of 100. */
export const REVIEW_THREADS_QUERY = `query($id:ID!,$after:String){
  node(id:$id){ ... on PullRequest { reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{isResolved}} } }
}`;
